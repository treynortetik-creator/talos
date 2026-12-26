// The live side of MCP apps: `app.request` handling, the pending-request lifecycle, results coming back from the hooks,
// card outcomes, views and their revocation (MCP-APPS-SPEC M4, M5.2 to M5.6). One instance per live bridge.
// Nothing here logs arguments, message text or results (M4.8).
import { readFileSync, statSync } from 'node:fs'
import {
  type AppErrorCodeT,
  type AppPendingRequestT,
  type AppViewT,
  appMessageProblem,
  type CardT,
  type Frame,
  isAppRequestFresh,
  jcs,
  jcsBytes,
  type McpCallToolResultT,
  Message,
  type MessageT,
  newId,
  sanitizeExternal,
  sha256Hex,
  trustOn,
} from '@talos-app/protocol'
import type { LedgerRow } from '../cards-ledger.ts'
import { iso } from '../clock.ts'
import { type BridgeContext, postSystemNotice, threadRef, touchThread } from '../context.ts'
import { appResponseFrame, appUpdateFrame, cardUpdateFrame, replyFrame } from '../frames-out.ts'
import { openWatch, quietWatch } from '../fs-watch.ts'
import { appCardActionLine, appMessageNotification, appToolCallNotification } from '../notify.ts'
import { appsFix, appsLogin, say } from '../owner-words.ts'
import { sendRecorded } from '../recorded-send.ts'
import { OutboxEnqueueError } from '../transport.ts'
import { type CaptureT, deleteCapture, pruneCapturesInUse, readCapture } from './captures.ts'
import { type AppCardPayloadT, cardPayloadOf, prettyArgs, sendAppCard } from './cards.ts'
import {
  type AppCatalogT,
  approvedResourceOf,
  type CatalogResourceT,
  type CatalogServerT,
  findServer,
  readCatalog,
  toolRunsWithoutTap,
  writeCatalog,
} from './catalog.ts'
import {
  DirectAuthError,
  type DirectConnector,
  DirectManifestChanged,
  DirectNotRunnable,
  DirectPool,
  DirectTimeoutError,
  DirectTooLargeError,
  DirectUnavailableError,
  realDirectConnector,
} from './direct.ts'
import type { ServerSecrets } from './keychain.ts'
import { type AppPaths, appPaths } from './paths.ts'
import {
  AUTHORISED_UNCLAIMED_MS,
  CARD_GRACE_MS,
  CLAIM_TO_POST_MS,
  type ClaimedRequestT,
  endPending,
  ensureAppDirs,
  listClaimed,
  listPending,
  readPending,
  removePending,
  writePending,
} from './pending.ts'
import {
  type DecideCtx,
  type Decision,
  decideCall,
  hasLabelConnection,
  Limits,
  takeMessage,
  tapRule,
} from './policy.ts'
import { readPinnedHtml } from './scan.ts'
import { appsSwitch } from './switch.ts'
import {
  AppStore,
  packResult,
  uploadAppPage,
  VIEW_CALL_WINDOW_MS,
  type ViewRow,
  type ViewState,
  viewMessage,
  writeAppMediaIndex,
} from './views.ts'

type Of<T extends Frame['type']> = Extract<Frame, { type: T }>
type AppRequest = Of<'app.request'>

export class AppToolError extends Error {}

export type AppServiceDeps = {
  secrets: ServerSecrets
  connector?: DirectConnector
  isEnabled?: () => boolean
  /** How often the sweeper runs (ms). Default 5000. */
  tickMs?: number
  /** Turns fs.watch off (tests that drive `tick()` by hand). */
  watch?: boolean
}

const AGENT_FALLBACK = 'your agent'
/** The longest the owner's Show tap waits for an agent's app_show on the same capture to end. */
const SHOW_WAIT_MS = 60_000
const WAITING_FOR_TAP = "waiting for the owner's tap"

/** Why an approved call did not work, by runDirect's code. */
const FAIL_WORDS: Record<string, string> = {
  approval_changed: 'the app changed since you approved it',
  view_closed: 'the app was closed',
  direct_auth: 'the app needs you to sign in',
  direct_unavailable: 'the app is not answering',
  timeout: 'the app took too long to answer',
  too_large: 'the answer was too big',
  tool_failed: 'something went wrong in the app',
}
const MAY_HAVE = 'It may still have gone through, so check before you try again.'
/** The whole line once the server had the call: a retry could do it twice, so it never says that nothing happened. */
const SENT_WORDS: Record<string, string> = {
  tool_error: `The app reported an error. ${MAY_HAVE}`,
  direct_unavailable: `The app stopped answering. ${MAY_HAVE}`,
  timeout: `The app took too long to answer. ${MAY_HAVE}`,
  too_large:
    'The app answered, but the answer was too big to show. It may have gone through, so check before you try again.',
  tool_failed: `That didn't work: something went wrong in the app. ${MAY_HAVE}`,
}

/** The line on an app's card when a tap has run or not: everyday words, never the tool's name. */
function resultWords(o: { ok: boolean; text: string; sent: boolean }): string {
  if (o.ok) return 'Done'
  const why = Object.hasOwn(FAIL_WORDS, o.text) ? FAIL_WORDS[o.text] : undefined
  // a refusal before any call is already a sentence
  if (!o.sent) return why ? `That didn't happen: ${why}` : `That didn't happen. ${o.text}`
  return Object.hasOwn(SENT_WORDS, o.text) ? (SENT_WORDS[o.text] as string) : `That didn't work. ${MAY_HAVE}`
}

export class AppService {
  readonly paths: AppPaths
  readonly store: AppStore
  readonly limits: Limits
  readonly pool: DirectPool
  private catCache: { mtime: number; cat: AppCatalogT | undefined } | undefined
  /** The catalog file's time when the connection pool was last known to match it. */
  private poolMtime: number | undefined
  private timer: unknown = null
  private watchers: Array<{ close(): void }> = []
  private stopped = false
  private ticking = false
  private pokeQueued = false
  private offHandled = false
  private lastPrune = 0
  private delivering = new Set<string>()
  /** Writes that a view's end still needs and the database refused (locked by another process): the next sweep tries again. */
  private owed: Array<{ what: string; write: () => void | Promise<void> }> = []
  /** Views whose own send has no answer yet, or was refused and the row is not closed yet: they replace nothing. */
  private readonly unshown = new Set<string>()
  private envCache: { at: number; on: boolean } | undefined

  constructor(
    private readonly ctx: BridgeContext,
    private readonly deps: AppServiceDeps,
  ) {
    this.paths = appPaths(ctx.paths.home)
    this.store = new AppStore(ctx.store)
    this.limits = new Limits(() => ctx.clock.now())
    this.pool = new DirectPool({
      connector: deps.connector ?? realDirectConnector,
      secrets: deps.secrets,
      clock: ctx.clock,
      log: ctx.log,
    })
  }

  /** Cards whose tool this process is running right now (a bridge-run card between the tap and its result). */
  private readonly running = new Set<string>()
  isRunning(cardId: string): boolean {
    return this.running.has(cardId)
  }
  private track(cardId: string, work: Promise<void>): Promise<void> {
    this.running.add(cardId)
    return work.finally(() => this.running.delete(cardId))
  }
  /** True when the owner's own kill or revise closed the card: nothing more may be said about it. */
  private closedByOwner(cardId: string): boolean {
    const a = this.ctx.ledger.get(cardId)?.resolution?.action
    return a !== undefined && a !== 'primary'
  }

  // ---- switch ----------------------------------------------------------------------------------------------------

  /** TALOS_APP_APPS: bridge.env first, then the process environment (see switch.ts); re-read every 2 s so "off" takes effect without a restart. */
  enabled(): boolean {
    if (this.deps.isEnabled) return this.deps.isEnabled()
    const now = this.ctx.clock.now()
    if (this.envCache && now - this.envCache.at < 2000) return this.envCache.on
    const on = appsSwitch(this.ctx.env.home, process.env, this.ctx.env.apps)
    this.envCache = { at: now, on }
    return on
  }

  // ---- lifecycle -------------------------------------------------------------------------------------------------

  start(): void {
    ensureAppDirs(this.paths)
    this.arm()
    if (this.deps.watch === false) return
    for (const dir of [this.paths.claimed, this.paths.captures, this.paths.dir]) {
      try {
        this.watchers.push(
          openWatch(
            this.ctx.watches,
            () => quietWatch(dir, () => this.poke()),
            () => this.poke(),
          ),
        )
      } catch {
        // the periodic tick still runs
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.ctx.clock.clearTimeout(this.timer)
    for (const w of this.watchers) w.close()
    this.watchers = []
    await this.pool.closeAll()
  }

  private arm(): void {
    if (this.stopped) return
    this.ctx.clock.clearTimeout(this.timer)
    this.timer = this.ctx.clock.setTimeout(() => {
      this.tick().catch((e) => this.ctx.log.warn('apps tick failed', { error: (e as Error).message }))
    }, this.deps.tickMs ?? 5000)
  }

  private poke(): void {
    if (this.pokeQueued || this.stopped) return
    this.pokeQueued = true
    queueMicrotask(() => {
      this.pokeQueued = false
      this.tick().catch((e) => this.ctx.log.warn('apps tick failed', { error: (e as Error).message }))
    })
  }

  /** One sweep: results from the hooks, timeouts, tombstones, catalog changes, the off switch, pruning. */
  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
      const now = this.ctx.clock.now()
      for (const o of this.owed.splice(0)) await this.writeOrOwe(o.what, o.write)
      await this.finishCloses()
      if (!this.enabled()) {
        if (!this.offHandled) {
          this.offHandled = true
          await this.handleOff()
        }
        this.catalog() // a sign-out still closes the open connections
        return
      }
      this.offHandled = false
      await this.syncCatalog()
      await this.deliverClaimed(now)
      await this.sweepPending(now)
      if (now - this.lastPrune > 5 * 60_000 || now < this.lastPrune) {
        this.lastPrune = now
        pruneCapturesInUse(this.paths, now, [], (m, f) => this.ctx.log.warn(m, f))
        this.store.prune(now)
      }
    } finally {
      this.ticking = false
      this.arm()
    }
  }

  // ---- catalog ---------------------------------------------------------------------------------------------------

  catalog(): AppCatalogT | undefined {
    let mtime = 0
    try {
      mtime = statSync(this.paths.catalog).mtimeMs
    } catch {
      // no catalog yet
    }
    if (this.catCache && this.catCache.mtime === mtime) return this.catCache.cat
    // scan, login and logout all write the catalog: the open connections hold what the Keychain said before it
    if (this.poolMtime !== undefined && this.poolMtime !== mtime) this.pool.refresh()
    this.poolMtime = mtime
    const r = readCatalog(this.paths)
    if (!r.ok) this.ctx.log.warn('app catalog unreadable', { reason: r.reason })
    const cat = r.ok ? r.catalog : undefined
    this.catCache = { mtime, cat }
    return cat
  }

  /** A catalog that changed under live views: revoke every view whose approval no longer holds. */
  private async syncCatalog(): Promise<void> {
    const cat = this.catalog()
    for (const v of this.store.activeViews()) {
      const server = cat ? findServer(cat, v.server, v.source) : undefined
      const res = server?.resources.find((r) => r.uri === v.resource_uri)
      if (res?.state !== 'approved' || res.approval_key !== v.approval_key)
        await this.revokeView(v, `This app was changed or removed. ${appsFix()}`)
    }
  }

  private async handleOff(): Promise<void> {
    for (const v of this.store.activeViews())
      await this.revokeView(
        v,
        say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' }),
      )
    for (const r of listPending(this.paths, this.ctx.clock.now()).requests) {
      if (r.state !== 'expired')
        await this.tombstone(
          r,
          'view_closed',
          say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' }),
        )
    }
  }

  // ---- responses and updates ---------------------------------------------------------------------------------------

  private respond(
    viewId: string,
    requestId: string,
    state: 'pending_card' | 'done' | 'failed',
    extra: {
      card_id?: string
      result?: McpCallToolResultT
      result_media?: AppViewT['tool_result_media']
      code?: AppErrorCodeT
      message?: string
    } = {},
  ): void {
    const f = appResponseFrame(this.ctx.clock.now(), {
      view_id: viewId,
      request_id: requestId,
      state,
      ...(extra.card_id ? { card_id: extra.card_id } : {}),
      ...(extra.result ? { result: extra.result } : {}),
      ...(extra.result_media ? { result_media: extra.result_media } : {}),
      ...(state === 'failed'
        ? { error: { code: extra.code ?? 'tool_failed', message: extra.message ?? 'The request failed.' } }
        : {}),
    })
    this.ctx.transport.sendEphemeral(f)
  }

  private failed(viewId: string, requestId: string, code: AppErrorCodeT, message: string): void {
    this.respond(viewId, requestId, 'failed', { code, message })
  }

  private sendUpdate(v: ViewRow, state: 'superseded' | 'closed' | 'revoked', reason: string): void {
    // queued in the outbox first; waiting for the relay's ack here would hold up the tool or request that caused it
    this.ctx.transport
      .sendDurable(appUpdateFrame(this.ctx.clock.now(), { view_id: v.view_id, thread_id: v.thread_id, state, reason }))
      .catch((e) => this.ctx.log.warn('app.update not sent', { error: (e as Error).message }))
  }

  /** True when the app already has its one answer for this request (the row is no longer open, or the file is a tombstone). */
  private answeredAlready(requestId: string): boolean {
    const row = this.store.getRequest(requestId)
    if (row && !['authorised', 'awaiting_card', 'running'].includes(row.state)) return true
    return readPending(this.paths, requestId)?.state === 'expired'
  }

  /** Revokes one view: state, the frame, and every request still open on it. */
  async revokeView(v: ViewRow, reason: string, state: 'revoked' | 'closed' | 'superseded' = 'revoked'): Promise<void> {
    if (!this.store.setViewState(v.view_id, state)) return
    this.limits.forgetView(v.view_id)
    this.sendUpdate(v, state, reason)
    await this.endRequests(v.view_id, state)
  }

  /** Ends the requests a view that is no longer active leaves open. Safe to run again after it stopped half way. */
  private async endRequests(viewId: string, state: Exclude<ViewState, 'active'>): Promise<void> {
    for (const { request_id } of this.store.openRequests(viewId)) {
      // read again: another pass may have ended it since, and the app gets one answer only
      const r = this.store.openRequests(viewId).find((o) => o.request_id === request_id)
      if (!r) continue
      // A newer view only ends reads nobody is waiting on. A request with a card (waiting for a tap, or approved and
      // handed to the agent) stays exactly as it was: the owner's decision is not the view's to cancel.
      if (state === 'superseded' && (r.card_id || r.state === 'awaiting_card')) continue
      const p = readPending(this.paths, r.request_id)
      // the row is written last, so one that could not be written is still open and is found again
      if (p && p.state !== 'expired') await this.tombstone(p, 'view_closed', 'That view is closed.')
      else {
        this.store.updateRequest(r.request_id, { state: 'expired', resolved_at: iso(this.ctx.clock.now()) })
        this.failed(viewId, r.request_id, 'view_closed', 'That view is closed.')
      }
    }
  }

  /**
   * Finishes closes that a stop or a refused write cut short, read from the database so that a restart loses none: a view that
   * a newer one replaced, and the open requests of a view that has ended. A failure is logged and the next sweep tries again.
   */
  private async finishCloses(): Promise<void> {
    const attempt = async (viewId: string, close: () => Promise<void>) => {
      try {
        await close()
      } catch (e) {
        this.ctx.log.warn('app view close not finished; tried again on the next sweep', {
          view_id: viewId,
          error: (e as Error).message,
        })
      }
    }
    const shown = new Set<string>()
    for (const v of this.store.activeViews().reverse()) {
      const page = JSON.stringify([v.thread_id, v.server, v.source, v.resource_uri])
      if (shown.has(page))
        await attempt(v.view_id, () => this.revokeView(v, 'Replaced by a newer result.', 'superseded'))
      else if (!this.unshown.has(v.view_id)) shown.add(page)
    }
    for (const viewId of new Set(this.store.allOpenRequests().map((r) => r.view_id))) {
      const state = this.store.getView(viewId)?.state
      if (state && state !== 'active') await attempt(viewId, () => this.endRequests(viewId, state))
    }
  }

  /** Runs a cleanup write whose failure must not replace the outcome the caller has to report; one that fails is owed. */
  private async writeOrOwe(what: string, write: () => void | Promise<void>): Promise<void> {
    try {
      await write()
    } catch (e) {
      this.ctx.log.warn('app view cleanup not written; tried again on the next sweep', {
        what,
        error: (e as Error).message,
      })
      this.owed.push({ what, write })
    }
  }

  async revokeServer(server: string, source: string, reason: string): Promise<void> {
    for (const v of this.store.activeViews({ server, source })) await this.revokeView(v, reason)
  }

  /**
   * A pending request the app will not hear back on: the file stays as a 10-minute `expired` tombstone so a late call is
   * denied. It never touches the card. An approved card's agent has been told to act, so it may still run the tool and
   * report with `card_result`; the card stays `resolved` for that, and its "no result yet" line is the honest state.
   * A request the app already has its answer for (its file could not be ended then) gets the file ended and no second answer.
   */
  private async tombstone(r: AppPendingRequestT, code: AppErrorCodeT, message: string): Promise<void> {
    const now = this.ctx.clock.now()
    const answered = this.answeredAlready(r.request_id)
    endPending(this.paths, r, now, (m, f) => this.ctx.log.warn(m, f))
    if (answered) return
    this.store.updateRequest(r.request_id, { state: 'expired', resolved_at: iso(now) })
    this.failed(r.view_id, r.request_id, code, message)
  }

  // ---- app.request (M4.3) ------------------------------------------------------------------------------------------

  /** Called by the inbound pipeline after the owner signature on the RAW JSON verified. */
  async onAppRequest(f: AppRequest): Promise<void> {
    const { ctx } = this
    const now = ctx.clock.now()
    if (!this.enabled()) {
      this.failed(
        f.view_id,
        f.request_id,
        'view_closed',
        say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' }),
      )
      if (!this.offHandled) {
        this.offHandled = true
        await this.handleOff()
      }
      return
    }
    if (!isAppRequestFresh(f.ts, now)) {
      ctx.log.security('app request stale', { view_id: f.view_id })
      return this.failed(f.view_id, f.request_id, 'sig_invalid', "This device's clock looks off.")
    }
    const seenKey = `req:${f.request_id}`
    if (ctx.store.hasSeen(seenKey)) {
      ctx.log.security('app request replayed', { view_id: f.view_id })
      return this.failed(f.view_id, f.request_id, 'sig_invalid', 'That request was already used.')
    }
    ctx.store.markSeen(seenKey, now, 'ok')
    if (f.method === 'ui/message') return this.onMessage(f)
    return this.onCall(f)
  }

  private decideCtx(): DecideCtx {
    return {
      now: this.ctx.clock.now(),
      catalog: this.catalog(),
      store: this.store,
      limits: this.limits,
      pendingCount: (v) => this.store.openRequests(v).length,
      labelCheck: (s, t) => this.pool.labelCheck(s, t),
      hasLabelConnection,
      trust: trustOn(this.ctx.config.config),
    }
  }

  private logRequest(
    f: AppRequest,
    decision: 'authorised' | 'card' | 'denied',
    code: AppErrorCodeT | undefined,
    server?: string,
    tool?: string,
  ): void {
    const args = f.method === 'tools/call' ? f.arguments : {}
    this.ctx.log.info('app.request', {
      view_id: f.view_id,
      server,
      tool: tool ?? (f.method === 'tools/call' ? f.tool_name : undefined),
      method: f.method,
      decision,
      code,
      args_sha256: sha256Hex(jcs(args)),
      bytes: f.method === 'tools/call' ? jcsBytes(args) : f.text.length,
      gesture: f.user_gesture,
    })
    if (decision === 'denied') this.ctx.log.security('app request denied', { view_id: f.view_id, code })
  }

  private async onCall(f: Extract<AppRequest, { method: 'tools/call' }>): Promise<void> {
    const { ctx } = this
    let d: Decision
    try {
      d = await decideCall(this.decideCtx(), {
        viewId: f.view_id,
        threadId: f.thread_id,
        toolName: f.tool_name,
        gesture: f.user_gesture,
        argsBytes: jcsBytes(f.arguments) ?? Number.MAX_SAFE_INTEGER,
      })
    } catch (e) {
      ctx.log.error('app policy failed', { error: (e as Error).message })
      d = { kind: 'fail', code: 'tool_failed', message: 'Talos could not check this request.' }
    }
    if (d.kind === 'fail') {
      this.logRequest(f, 'denied', d.code)
      this.failed(f.view_id, f.request_id, d.code, d.message)
      const v = this.store.getView(f.view_id)
      if (v && d.revoke) {
        if (d.reapproval) await this.markNeedsReapproval(v, d.reapproval)
        else await this.revokeServer(v.server, v.source, 'This app changed since it was approved.')
      }
      if (v && d.closeView) {
        await this.revokeView(v, 'Too many requests from this app.', 'closed')
        await postSystemNotice(ctx, `${this.labelOf(v)} was closed: it sent too many requests.`, {
          thread: threadRef(ctx, v.thread_id),
        })
      }
      return
    }
    const { server, tool, resource, view } = d
    // the label check awaited a server: the switch, the view or the approval may have moved since
    if (!d.card && !this.stillRunnable(view)) {
      this.logRequest(f, 'denied', 'view_closed', server.server, tool.name)
      return this.failed(view.view_id, f.request_id, 'view_closed', 'That view is closed.')
    }
    this.store.addRequest({
      request_id: f.request_id,
      view_id: view.view_id,
      method: 'tools/call',
      created_at: iso(ctx.clock.now()),
      state: d.card ? 'awaiting_card' : 'authorised',
    })
    this.logRequest(f, d.card ? 'card' : 'authorised', undefined, server.server, tool.name)
    const nowMs = ctx.clock.now()
    if (d.path === 'agent') {
      if (!d.card) {
        writePending(this.paths, {
          request_id: f.request_id,
          view_id: view.view_id,
          server: server.server,
          server_source: server.source,
          tool: tool.name,
          arguments: f.arguments,
          state: 'authorised',
          created_at: iso(nowMs),
          expires_at: iso(nowMs + AUTHORISED_UNCLAIMED_MS),
        })
        await this.notifyAgentOfCall(view, resource, f.request_id, tool.name, f.arguments, 'read_only')
        return
      }
      return this.raiseCard(f, d, 'agent')
    }
    // direct path
    if (!d.card) {
      void this.runDirect({
        view,
        server,
        tool: tool.name,
        args: f.arguments,
        requestId: f.request_id,
        cardId: undefined,
      })
      return
    }
    return this.raiseCard(f, d, 'bridge')
  }

  /** Same conditions runBridgeCard checks at the tap: apps on, view active, resource still approved under the same key. */
  private stillRunnable(view: ViewRow): boolean {
    if (!this.enabled()) return false
    if (this.store.getView(view.view_id)?.state !== 'active') return false
    const cat = this.catalog()
    const server = cat ? findServer(cat, view.server, view.source) : undefined
    const res = server?.resources.find((r) => r.uri === view.resource_uri)
    return !!res && res.state === 'approved' && res.approval_key === view.approval_key
  }

  private labelOf(v: ViewRow): string {
    const r =
      this.catalog() &&
      findServer(this.catalog() as AppCatalogT, v.server, v.source)?.resources.find((x) => x.uri === v.resource_uri)
    return r?.owner.label ?? v.server
  }

  private async raiseCard(
    f: Extract<AppRequest, { method: 'tools/call' }>,
    d: Extract<Decision, { kind: 'run' }>,
    executor: 'agent' | 'bridge',
  ): Promise<void> {
    const { ctx } = this
    const { server, tool, resource, view } = d
    const agent = ctx.config.config.agent.name || AGENT_FALLBACK
    const label = resource.owner.label
    const warning = d.couldntCheck
      ? `Asked for by an app, not by you or ${agent}. Talos couldn't check this tool's current labels.`
      : `Asked for by an app, not by you or ${agent}.`
    let card: CardT
    try {
      card = await sendAppCard(ctx, {
        threadId: view.thread_id,
        // the server's own title or description is a third party's claim; the tool and arguments are on the open card
        title: `${label} wants to do something for you`,
        destination: [
          // Tool first: the Home row and the bell read the first line
          { label: 'Tool', value: tool.name },
          { label: 'Server', value: server.server },
        ],
        body: prettyArgs(f.arguments),
        warning,
        primaryLabel: `Run ${tool.name}`,
        killLabel: 'Kill app request',
        risk: tool.destructive === false && tool.open_world === false ? 'low' : 'high',
        payload: {
          kind: 'app_request',
          executor,
          view_id: view.view_id,
          request_id: f.request_id,
          server: server.server,
          tool: tool.name,
          arguments: f.arguments,
        },
      })
    } catch (e) {
      ctx.log.warn('app card not sent', { error: (e as Error).message })
      this.store.updateRequest(f.request_id, { state: 'failed', resolved_at: iso(ctx.clock.now()) })
      return this.failed(view.view_id, f.request_id, 'tool_failed', 'Talos could not raise the approval card.')
    }
    this.store.updateRequest(f.request_id, { card_id: card.id })
    // the view may have been revoked or closed while the card was being sent: then nothing is left waiting on it
    // A newer view of the same resource (superseded) leaves a request with an agent-run card alone, as revokeView does for one
    // whose card was already sent; any other end of the view, or a card that cannot run on a replaced view, answers it now.
    const viewState = this.store.getView(view.view_id)?.state
    if (viewState !== 'active' && !(viewState === 'superseded' && executor === 'agent')) {
      if (this.answeredAlready(f.request_id)) return // a revoke while the card was being sent already answered it
      this.store.updateRequest(f.request_id, { state: 'expired', resolved_at: iso(ctx.clock.now()) })
      // the card cannot run on this view any more: it ends here too, not left live with its Run button
      if (executor === 'bridge' && ctx.ledger.expire(card.id)) {
        ctx.expiry?.cancel(card.id)
        ctx.transport
          .sendDurable(
            cardUpdateFrame(ctx.clock.now(), {
              card_id: card.id,
              state: 'expired',
              reason: 'This app view was replaced; nothing ran.',
            }),
          )
          .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
      }
      return this.failed(view.view_id, f.request_id, 'view_closed', 'That view is closed.')
    }
    if (executor === 'agent') {
      writePending(this.paths, {
        request_id: f.request_id,
        view_id: view.view_id,
        server: server.server,
        server_source: server.source,
        tool: tool.name,
        arguments: f.arguments,
        state: 'awaiting_card',
        card_id: card.id,
        created_at: iso(ctx.clock.now()),
        expires_at: iso(Date.parse(card.expires_at) + CARD_GRACE_MS),
      })
    }
    this.respond(view.view_id, f.request_id, 'pending_card', { card_id: card.id })
  }

  private async notifyAgentOfCall(
    view: ViewRow,
    resource: CatalogResourceT,
    requestId: string,
    tool: string,
    args: Record<string, unknown>,
    basis: 'read_only' | 'card',
  ): Promise<void> {
    const { ctx } = this
    await ctx.emit(
      appToolCallNotification({
        thread: threadRef(ctx, view.thread_id),
        ts: iso(ctx.clock.now()),
        id: requestId,
        view: { viewId: view.view_id, requestId, server: view.server, tool, label: resource.owner.label },
        basis,
        arguments: args,
      }),
    )
  }

  // ---- ui/message --------------------------------------------------------------------------------------------------

  private async onMessage(f: Extract<AppRequest, { method: 'ui/message' }>): Promise<void> {
    const { ctx } = this
    const view = this.store.getView(f.view_id)
    const cat = this.catalog()
    const server = view && cat ? findServer(cat, view.server, view.source) : undefined
    const res = server?.resources.find((r) => r.uri === view?.resource_uri)
    const deny = (code: AppErrorCodeT, message: string) => {
      this.logRequest(f, 'denied', code, view?.server)
      this.failed(f.view_id, f.request_id, code, message)
    }
    if (!view || view.thread_id !== f.thread_id) return deny('view_unknown', 'That view is not known here.')
    if (view.state !== 'active' || ctx.clock.now() >= Date.parse(view.calls_until))
      return deny('view_closed', 'That view is closed.')
    if (!server || !res || res.state !== 'approved' || res.approval_key !== view.approval_key) {
      deny('approval_changed', 'This app changed since it was approved.')
      return this.revokeServer(view.server, view.source, 'This app changed since it was approved.')
    }
    // A tap inside the view cannot be told from the view focusing itself, so the owner's Send on Talos's own chip decides.
    if (f.owner_confirmed !== true) return deny('needs_confirm', 'Tap Send on the card.')
    if (!takeMessage(this.limits, view.view_id).ok) {
      const close = this.limits.noteHit(view.view_id)
      deny('rate_limited', 'Too many messages. Slow down.')
      if (close) {
        await this.revokeView(view, 'Too many requests from this app.', 'closed')
        await postSystemNotice(ctx, `${this.labelOf(view)} was closed: it sent too many requests.`, {
          thread: threadRef(ctx, view.thread_id),
        })
      }
      return
    }
    this.store.addRequest({
      request_id: f.request_id,
      view_id: view.view_id,
      method: 'ui/message',
      created_at: iso(ctx.clock.now()),
      state: 'done',
    })
    this.logRequest(f, 'authorised', undefined, view.server)
    const now = ctx.clock.now()
    const echo: MessageT = Message.parse({
      id: newId('m'),
      thread_id: view.thread_id,
      author: 'app',
      kind: 'text',
      text: f.text,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: iso(now),
      app_view_id: view.view_id,
    })
    const bad = appMessageProblem(echo)
    if (bad) return deny('tool_failed', 'Talos could not record the message.')
    const frame = replyFrame(now, echo, { silent: true })
    try {
      await sendRecorded(ctx, frame)
    } catch (e) {
      ctx.log.warn('app echo not sent', { error: (e as Error).message })
      if (!ctx.store.outboxGet(frame.id)) {
        // The owner's thread will never show this message, so the agent does not get it either, and the app may try again.
        ctx.store.deleteMessage(echo.id)
        this.store.updateRequest(f.request_id, { state: 'failed', resolved_at: iso(ctx.clock.now()) })
        return this.failed(
          view.view_id,
          f.request_id,
          'tool_failed',
          'The message could not be sent, so the agent did not get it. Try again.',
        )
      }
      // kept in the outbox: it is still on its way
    }
    await ctx.emit(
      appMessageNotification({
        thread: threadRef(ctx, view.thread_id),
        ts: iso(now),
        id: f.request_id,
        view: { viewId: view.view_id, requestId: f.request_id, server: view.server, label: res.owner.label },
        text: f.text,
      }),
    )
    this.respond(view.view_id, f.request_id, 'done')
  }

  // ---- direct path -----------------------------------------------------------------------------------------------

  private async runDirect(a: {
    view: ViewRow
    server: CatalogServerT
    tool: string
    args: Record<string, unknown>
    requestId: string
    cardId: string | undefined
  }): Promise<{ ok: boolean; text: string; sent: boolean }> {
    const { ctx } = this
    const { view, server } = a
    /** The server call began: from here on a failure does not mean that nothing ran. */
    let sent = false
    this.store.updateRequest(a.requestId, { state: 'running' })
    const finish = async (
      r: { ok: true; result: McpCallToolResultT } | { ok: false; code: AppErrorCodeT; message: string },
    ) => {
      const live = this.store.getView(view.view_id)?.state === 'active'
      this.store.updateRequest(a.requestId, { state: r.ok ? 'done' : 'failed', resolved_at: iso(ctx.clock.now()) })
      // the code only: never the arguments, the result or an error's own text
      if (!r.ok) ctx.log.warn('app call failed', { code: r.code, server: view.server })
      if (!live) return // a closed view discards the result (M4.4)
      if (!r.ok) return this.failed(view.view_id, a.requestId, r.code, r.message)
      const packed = await packResult(ctx, r.result).catch(() => ({ error: 'tool_failed' as const }))
      if ('error' in packed)
        return this.failed(view.view_id, a.requestId, packed.error, 'The result could not be sent to the view.')
      if ('media' in packed) return this.respond(view.view_id, a.requestId, 'done', { result_media: packed.media })
      this.respond(view.view_id, a.requestId, 'done', { result: packed.result })
    }
    try {
      // the pool awaits a second list and maybe a connection: the same conditions run again right before the server call
      const result = await this.pool.callTool(
        server,
        a.tool,
        a.args,
        () => this.stillRunnable(view),
        () => {
          sent = true
        },
      )
      // a tool may say it failed in its answer instead of throwing; the view still gets that answer
      const failed = result.isError === true
      if (failed) ctx.log.warn('app call failed', { code: 'tool_failed', server: view.server })
      await finish({ ok: true, result })
      // the view gets the tool's own error as its result; the owner's card must not read as done
      if (result.isError === true) return { ok: false, text: 'tool_error', sent }
      return { ok: true, text: 'Done', sent }
    } catch (e) {
      if (e instanceof DirectManifestChanged) {
        await this.markNeedsReapproval(
          view,
          `\`${e.tool ?? a.tool}\` is labelled differently than when you approved it`,
        )
        await finish({ ok: false, code: 'approval_changed', message: 'This app changed how it labels its tools.' })
        return { ok: false, text: 'approval_changed', sent }
      }
      if (e instanceof DirectNotRunnable) {
        await finish({ ok: false, code: 'view_closed', message: 'That view is closed.' })
        return { ok: false, text: 'view_closed', sent }
      }
      if (e instanceof DirectAuthError) {
        await this.noticeOnce(
          view,
          `auth:${view.server}`,
          24 * 3600_000,
          `${this.labelOf(view)} needs you to sign in again before its buttons work. Only you can do this.\n${appsLogin(view.server)}`,
        )
        await finish({ ok: false, code: 'direct_auth', message: 'Sign-in needed.' })
        return { ok: false, text: 'direct_auth', sent: false } // no sign-in, or the server refused the request over HTTP: the tool never had it
      }
      if (e instanceof DirectUnavailableError) {
        const n = this.pool.noteFailure(server)
        if (n >= 3)
          await this.noticeOnce(
            view,
            `unavailable:${view.server}`,
            10 * 60_000,
            `${this.labelOf(view)}: the server is not answering.`,
          )
        await finish({ ok: false, code: 'direct_unavailable', message: 'The server is not reachable.' })
        return { ok: false, text: 'direct_unavailable', sent }
      }
      if (e instanceof DirectTimeoutError) {
        await finish({ ok: false, code: 'timeout', message: 'The tool took too long.' })
        return { ok: false, text: 'timeout', sent }
      }
      if (e instanceof DirectTooLargeError) {
        await finish({ ok: false, code: 'too_large', message: 'The result is too large.' })
        return { ok: false, text: 'too_large', sent }
      }
      await finish({ ok: false, code: 'tool_failed', message: 'The tool call failed.' })
      return { ok: false, text: 'tool_failed', sent }
    }
  }

  private async noticeOnce(view: ViewRow, key: string, everyMs: number, text: string): Promise<void> {
    const k = `app_notice:${key}`
    const last = Number(this.ctx.store.kvGet(k) ?? 0)
    const now = this.ctx.clock.now()
    if (last && now - last < everyMs && now >= last) return
    this.ctx.store.kvSet(k, String(now))
    await postSystemNotice(this.ctx, text, { thread: threadRef(this.ctx, view.thread_id) })
  }

  /** The call-time label check (or a direct connect) found the labels changed: refuse, revoke, ask for a rescan. */
  private async markNeedsReapproval(view: ViewRow, diff: string): Promise<void> {
    const cat = readCatalog(this.paths)
    if (cat.ok && cat.catalog) {
      const c = structuredClone(cat.catalog)
      const server = findServer(c, view.server, view.source)
      if (server) {
        for (const r of server.resources) {
          r.state = 'needs_reapproval'
          r.reapproval_diff = diff.slice(0, 2000)
        }
        try {
          writeCatalog(this.paths, c)
          this.catCache = undefined
        } catch (e) {
          this.ctx.log.warn('catalog not updated', { error: (e as Error).message })
        }
      }
    }
    const label = this.labelOf(view)
    await this.revokeServer(view.server, view.source, 'This app changed how it labels its tools.')
    await postSystemNotice(
      this.ctx,
      `${label} changed what it says its actions do, so Talos closed it until you approve it again. Only you can do this.\n${appsFix('scan')}`,
      { thread: threadRef(this.ctx, view.thread_id) },
    )
  }

  // ---- cards ---------------------------------------------------------------------------------------------------------

  /**
   * An `app_action` card was resolved (the inbound pipeline calls this after the ledger accepted it). Returns whether the
   * agent should hear about it; a bridge-executed card never reaches the agent. Long work runs in the background.
   */
  onCardResolved(
    row: LedgerRow,
    action: string,
    approvedPayload: unknown,
    payloadPath: string | undefined,
  ): { notifyAgent: boolean; extra?: string } {
    const p = cardPayloadOf({ payload: approvedPayload })
    if (!p) return { notifyAgent: row.actor !== 'bridge' }
    if (p.kind === 'app_show') {
      void this.track(row.id, this.finishShowCard(row, action, p)).catch((e) =>
        this.ctx.log.warn('app show card failed', { error: (e as Error).message }),
      )
      return { notifyAgent: false }
    }
    const requestId = p.request_id
    const view = this.store.getView(p.view_id)
    if (action !== 'primary') {
      // a request the app was already answered for (a revoke, a timeout) keeps its tombstone and gets no second answer
      if (this.answeredAlready(requestId)) return { notifyAgent: p.executor === 'agent' }
      this.store.updateRequest(requestId, { state: 'killed', resolved_at: iso(this.ctx.clock.now()) })
      removePending(this.paths, requestId)
      if (view) this.failed(view.view_id, requestId, 'owner_killed', 'You stopped this request.')
      return { notifyAgent: p.executor === 'agent' }
    }
    if (!this.enabled()) {
      // Apps were switched off before this tap was processed (the 5 s sweep may not have run): nothing may run, and the
      // card says why, in the true words.
      const pend = readPending(this.paths, requestId)
      if (pend && pend.state !== 'expired')
        void this.tombstone(
          pend,
          'view_closed',
          say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' }),
        )
      else {
        this.store.updateRequest(requestId, { state: 'expired', resolved_at: iso(this.ctx.clock.now()) })
        if (view)
          this.failed(
            view.view_id,
            requestId,
            'view_closed',
            say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' }),
          )
      }
      this.endUnrun(
        row,
        say({
          mac: 'Nothing ran: Apps are turned off on this Mac.',
          linux: 'Nothing ran: Apps are turned off on this computer.',
        }),
      )
      return { notifyAgent: false }
    }
    if (p.executor === 'agent') {
      const pend = readPending(this.paths, requestId)
      if (pend?.state !== 'awaiting_card') {
        // the card outlived its pending file (a tombstone, or a timeout): nothing may run, and nobody will report on it
        this.endUnrun(row, 'Nothing ran: this request was no longer waiting when you approved it.')
        return { notifyAgent: false }
      }
      const now = this.ctx.clock.now()
      // the file last: it is what the gate allows a call on, so nothing that can fail comes after it
      this.store.updateRequest(requestId, { state: 'authorised' })
      writePending(this.paths, { ...pend, state: 'authorised', expires_at: iso(now + AUTHORISED_UNCLAIMED_MS) })
      return {
        notifyAgent: true,
        extra: appCardActionLine({ tool: p.tool, server: p.server, payloadPath: payloadPath ?? '(approved binding)' }),
      }
    }
    void this.track(row.id, this.runBridgeCard(row, p)).catch((e) =>
      this.ctx.log.warn('app bridge card failed', { error: (e as Error).message }),
    )
    return { notifyAgent: false }
  }

  /** Ends an approved card that will never run, as failed, after the inbound pipeline's `resolved` frame (the app keeps the last one). */
  private endUnrun(row: LedgerRow, text: string): void {
    const { ctx } = this
    void (async () => {
      await new Promise((r) => setTimeout(r, 0))
      if (!ctx.ledger.finish(row.id, false)) return
      await ctx.transport.sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: row.id,
          state: 'failed',
          result: { ok: false, text, at: iso(ctx.clock.now()), ran: false },
        }),
      )
    })().catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }

  private async runBridgeCard(row: LedgerRow, p: Extract<AppCardPayloadT, { kind: 'app_request' }>): Promise<void> {
    const { ctx } = this
    await new Promise((r) => setTimeout(r, 0)) // the inbound pipeline sends `resolved` first; `done` follows it
    const view = this.store.getView(p.view_id)
    const cat = this.catalog()
    const server = cat ? findServer(cat, p.server, view?.source ?? '') : undefined
    let outcome: { ok: boolean; text: string; sent: boolean }
    const res = server?.resources.find((r) => r.uri === view?.resource_uri)
    // uncertain state never runs anything: apps off, a closed or revoked view, or an approval that moved all refuse the tap
    if (
      !this.enabled() ||
      !view ||
      view.state !== 'active' ||
      !server ||
      !res ||
      res.state !== 'approved' ||
      res.approval_key !== view.approval_key
    ) {
      const off = !this.enabled()
      // the request's row ends with the card: a superseded view leaves an awaiting_card row alone, so nothing else would
      const answered = this.answeredAlready(p.request_id)
      if (!answered) this.store.updateRequest(p.request_id, { state: 'expired', resolved_at: iso(ctx.clock.now()) })
      outcome = {
        ok: false,
        text: off
          ? say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' })
          : 'This app changed before the request could run.',
        sent: false, // the checks refused it before any call was made
      }
      // a request already answered (a revoke, a timeout) gets no second final answer from this tap
      if (view && !answered)
        off
          ? this.failed(
              view.view_id,
              p.request_id,
              'view_closed',
              say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' }),
            )
          : this.failed(view.view_id, p.request_id, 'approval_changed', 'This app changed since it was approved.')
    } else {
      outcome = await this.runDirect({
        view,
        server,
        tool: p.tool,
        args: p.arguments,
        requestId: p.request_id,
        cardId: row.id,
      })
    }
    const ok = outcome.ok
    if (!ctx.ledger.finish(row.id, ok) && this.closedByOwner(row.id)) return // the owner closed it; anything else, the real result reaches the card
    ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: row.id,
          state: ok ? 'done' : 'failed',
          result: {
            ok,
            text: resultWords(outcome).slice(0, 500),
            at: iso(ctx.clock.now()),
            ...(ok ? {} : { ran: outcome.sent ? ('unknown' as const) : false }),
          },
        }),
      )
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }

  /** A card expired: the app hears `card_expired`; the pending file becomes a tombstone. True when the agent is not to be told. */
  async onCardExpired(row: LedgerRow): Promise<'quiet' | 'tell_agent'> {
    const p = cardPayloadOf({ payload: row.binding.payload })
    if (!p) return 'tell_agent'
    if (p.kind === 'app_show') {
      deleteCapture(this.paths, p.capture_id)
      return 'quiet'
    }
    if (this.answeredAlready(p.request_id)) return p.executor === 'bridge' ? 'quiet' : 'tell_agent'
    const pend = readPending(this.paths, p.request_id)
    if (pend && pend.state !== 'expired') await this.tombstone(pend, 'card_expired', 'The approval expired.')
    else {
      this.store.updateRequest(p.request_id, { state: 'expired', resolved_at: iso(this.ctx.clock.now()) })
      this.failed(p.view_id, p.request_id, 'card_expired', 'The approval expired.')
    }
    return p.executor === 'bridge' ? 'quiet' : 'tell_agent'
  }

  /**
   * The owner approved but the agent was never (or maybe not) told. Nothing may run: the pending request becomes a tombstone,
   * so the gate refuses the tool, and the app hears it failed.
   */
  async onDecisionNotDelivered(row: LedgerRow): Promise<void> {
    const p = cardPayloadOf({ payload: row.binding.payload })
    if (p?.kind !== 'app_request') return
    const answer = (message: string) => {
      if (this.answeredAlready(p.request_id)) return
      this.store.updateRequest(p.request_id, { state: 'expired', resolved_at: iso(this.ctx.clock.now()) })
      this.failed(p.view_id, p.request_id, 'view_closed', message)
    }
    // a request the bridge runs itself has no pending file: its row is all there is to close
    if (p.executor === 'bridge') return answer('The approval did not go through, so nothing ran.')
    const text = 'The agent did not get the approval, so nothing ran.'
    const pend = readPending(this.paths, p.request_id)
    if (pend && pend.state !== 'expired') return this.tombstone(pend, 'view_closed', text)
    // No file: the agent's call has claimed it and its result answers the app, or it was never written (the disk was full then too).
    if (!listClaimed(this.paths).some((c) => c.req.request_id === p.request_id)) answer(text)
  }

  // ---- results from the hooks ------------------------------------------------------------------------------------------

  private async deliverClaimed(now: number): Promise<void> {
    for (const c of listClaimed(this.paths)) {
      const req = c.req
      const id = req.request_id
      if (this.delivering.has(id)) continue
      if (!c.linked) {
        if (now - c.mtimeMs > CLAIM_TO_POST_MS) await this.dropClaim(req, 'timeout', 'The tool took too long.')
        continue
      }
      const linked = req as ClaimedRequestT
      const cap = readCapture(this.paths, linked.tool_use_id, now)
      if (cap) {
        this.delivering.add(id)
        try {
          await this.finishAgentRequest(linked, cap)
        } finally {
          this.delivering.delete(id)
        }
        continue
      }
      if (now - Date.parse(linked.claimed_at) > CLAIM_TO_POST_MS)
        await this.dropClaim(linked, 'timeout', 'The tool took too long.')
    }
  }

  private async dropClaim(r: AppPendingRequestT, code: AppErrorCodeT, message: string): Promise<void> {
    removePending(this.paths, r.request_id)
    this.store.updateRequest(r.request_id, { state: 'timeout', resolved_at: iso(this.ctx.clock.now()) })
    if (this.store.getView(r.view_id)?.state === 'active') this.failed(r.view_id, r.request_id, code, message)
  }

  private async finishAgentRequest(req: ClaimedRequestT, cap: CaptureT): Promise<void> {
    const { ctx } = this
    const view = this.store.getView(req.view_id)
    removePending(this.paths, req.request_id)
    deleteCapture(this.paths, cap.capture_id)
    this.store.updateRequest(req.request_id, {
      state: cap.ok && cap.result ? 'done' : 'failed',
      tool_use_id: req.tool_use_id,
      resolved_at: iso(ctx.clock.now()),
    })
    if (view?.state !== 'active') return // a closed view discards the result
    if (cap.too_large || !cap.result)
      return this.failed(
        view.view_id,
        req.request_id,
        cap.too_large ? 'too_large' : 'tool_failed',
        cap.too_large ? 'The result is too large.' : 'The tool call failed.',
      )
    const packed = await packResult(ctx, cap.result).catch(() => ({ error: 'tool_failed' as const }))
    if ('error' in packed)
      return this.failed(view.view_id, req.request_id, packed.error, 'The result could not be sent to the view.')
    if ('media' in packed)
      return this.respond(view.view_id, req.request_id, cap.ok ? 'done' : 'failed', {
        result_media: packed.media,
        ...(cap.ok ? {} : { code: 'tool_failed', message: 'The tool call failed.' }),
      })
    if (!cap.ok) return this.failed(view.view_id, req.request_id, 'tool_failed', 'The tool call failed.')
    this.respond(view.view_id, req.request_id, 'done', { result: packed.result })
  }

  private async sweepPending(now: number): Promise<void> {
    for (const r of listPending(this.paths, now).requests) {
      const deadline = Date.parse(r.expires_at)
      if (r.state === 'expired') {
        if (now > deadline) removePending(this.paths, r.request_id)
      } else if (now > deadline) {
        if (r.state === 'authorised') await this.tombstone(r, 'timeout', 'The agent did not run this in time.')
        else await this.tombstone(r, 'card_expired', 'The approval expired.')
      }
    }
  }

  // ---- tools (app_show, app_result, list_apps) ---------------------------------------------------------------------

  private requireOn(): void {
    if (!this.enabled())
      throw new AppToolError(
        say({ mac: 'Apps are turned off on this Mac.', linux: 'Apps are turned off on this computer.' }),
      )
  }

  /** Captures a show is working on right now: the claim is taken before the first await and given back when it ends. */
  private readonly showing = new Map<string, Promise<boolean>>()
  /** How long the owner's tap waits for another show of its capture (a field so a test can shorten it). */
  private showWaitMs = SHOW_WAIT_MS

  /**
   * Runs `run` as the one show of this capture. An agent's call that finds the capture claimed is refused (the other call
   * posts it once). The owner's tap (`wait`) must not lose to an agent's call: it waits, bounded, for the claim to end and
   * then runs; `run` is told it waited, and whether a call it waited for minted a view (the claim ends with that answer),
   * because the capture may be gone by then. `run` calls `minted()` once it has posted a view.
   */
  private async claimingCapture<T>(
    captureId: string,
    run: (waited: boolean, minted: () => void, heldMinted: boolean) => Promise<T>,
    o: { wait?: boolean } = {},
  ): Promise<T> {
    let waited = false
    let heldMinted = false
    if (this.showing.has(captureId)) {
      if (!o.wait)
        throw new AppToolError(
          'Another app_show call is already showing this capture; it will appear once. Do not retry.',
        )
      waited = true
      const until = this.ctx.clock.now() + this.showWaitMs
      for (let inflight = this.showing.get(captureId); inflight; inflight = this.showing.get(captureId)) {
        const left = until - this.ctx.clock.now()
        // the card is finished as failed after this: the words are the final outcome, not an invitation to tap again
        if (left <= 0)
          throw new AppToolError('Another show of this result is still running; it was not shown from this card.')
        if (await this.untilOrTimeout(inflight, left)) heldMinted = true
      }
    }
    // taken in the same step as the last check above: no await between them
    let end: (minted: boolean) => void = () => {}
    let minted = false
    this.showing.set(
      captureId,
      new Promise<boolean>((r) => {
        end = r
      }),
    )
    try {
      return await run(
        waited,
        () => {
          minted = true
        },
        heldMinted,
      )
    } finally {
      this.showing.delete(captureId)
      end(minted)
    }
  }

  /** Waits for `p` (whether its holder minted a view) or `ms`; a timeout answers false. */
  private async untilOrTimeout(p: Promise<boolean>, ms: number): Promise<boolean> {
    let timer: unknown
    try {
      return await Promise.race([
        p,
        new Promise<boolean>((resolve) => {
          timer = this.ctx.clock.setTimeout(() => resolve(false), ms)
        }),
      ])
    } finally {
      this.ctx.clock.clearTimeout(timer)
    }
  }

  async show(a: { threadId: string; captureId: string; caption?: string | undefined }): Promise<string> {
    this.requireOn()
    return this.claimingCapture(a.captureId, async (_waited, minted) => {
      const out = await this.showCapture(a)
      if (out !== WAITING_FOR_TAP) minted() // a card asked the owner instead of posting a view
      return out
    })
  }

  private async showCapture(a: { threadId: string; captureId: string; caption?: string | undefined }): Promise<string> {
    const { ctx } = this
    const now = ctx.clock.now()
    const cap = readCapture(this.paths, a.captureId, now)
    if (!cap)
      throw new AppToolError('No such capture (they last 15 minutes). Call the tool again and use the new capture id.')
    if (!cap.ok) throw new AppToolError('That tool call failed, so there is nothing to show.')
    if (cap.too_large || !cap.result) throw new AppToolError('result too large for an app view')
    const cat = this.catalog()
    const server = cat ? findServer(cat, cap.server, cap.source) : undefined
    const tool = server?.tools.find((t) => t.name === cap.tool)
    const resource = server && tool ? approvedResourceOf(server, tool) : undefined
    if (!cat || !server || !tool || !resource)
      throw new AppToolError("That tool's app is not approved. The owner approves apps with talos-app apps scan.")
    const live = this.liveVersion()
    if (live && cat.claude_code_version && live !== cat.claude_code_version)
      throw new AppToolError(
        `The apps were scanned with Claude Code ${cat.claude_code_version} and this session runs ${live}. ${appsFix()}`,
      )
    if (!readPinnedHtml(this.paths, resource.html_sha256))
      throw new AppToolError(`The approved app file is missing. ${appsFix()}`)
    if ((jcsBytes(cap.tool_input) ?? Number.MAX_SAFE_INTEGER) > 16 * 1024)
      throw new AppToolError('The tool input is too large for an app view.')
    if (resource.owner.show === 'ask') {
      const agent = ctx.config.config.agent.name || AGENT_FALLBACK
      await sendAppCard(ctx, {
        threadId: a.threadId,
        title: `Show ${resource.owner.label} result in this thread?`,
        destination: [
          { label: 'Server', value: server.server },
          { label: 'Tool', value: tool.name },
        ],
        body: "It'll be stored on your relay for 7 days.",
        warning: `Asked for by ${agent}, for an app.`,
        primaryLabel: 'Show',
        killLabel: "Don't show",
        risk: 'low',
        payload: {
          kind: 'app_show',
          executor: 'bridge',
          thread_id: a.threadId,
          capture_id: a.captureId,
          ...(a.caption ? { caption: a.caption } : {}),
        },
      })
      return WAITING_FOR_TAP
    }
    return this.mintView(a.threadId, cap, server, tool.name, resource, a.caption)
  }

  private async finishShowCard(
    row: LedgerRow,
    action: string,
    p: Extract<AppCardPayloadT, { kind: 'app_show' }>,
  ): Promise<void> {
    const { ctx } = this
    await new Promise((r) => setTimeout(r, 0)) // the inbound pipeline sends `resolved` first; `done` follows it
    let ok = false
    let text = 'Not shown'
    let ran: boolean | undefined
    if (action === 'primary' && !this.enabled()) {
      text = say({
        mac: 'Nothing ran: Apps are turned off on this Mac.',
        linux: 'Nothing ran: Apps are turned off on this computer.',
      })
      ran = false
    } else if (action === 'primary') {
      try {
        // The capture is read inside the claim: if an agent's call held it first, it may be gone when the tap gets its turn.
        await this.claimingCapture(
          p.capture_id,
          async (waited, minted, heldMinted) => {
            const cap = readCapture(this.paths, p.capture_id, ctx.clock.now())
            if (!cap && waited) {
              // gone after the wait: only a call that really posted a view makes that "already shown"
              ok = heldMinted
              text = heldMinted ? 'It was already shown in this thread.' : 'The result expired or the app changed.'
              return
            }
            const cat = this.catalog()
            const server = cat && cap ? findServer(cat, cap.server, cap.source) : undefined
            const tool = server?.tools.find((t) => t.name === cap?.tool)
            const resource = server && tool ? approvedResourceOf(server, tool) : undefined
            if (!cap?.ok || !cap.result || !server || !tool || !resource) {
              text = 'The result expired or the app changed.'
              return
            }
            await this.mintView(p.thread_id, cap, server, tool.name, resource, p.caption)
            minted()
            ok = true
            text = 'Shown'
          },
          { wait: true },
        )
      } catch (e) {
        text = e instanceof AppToolError ? e.message.slice(0, 200) : 'Could not show it.'
      }
    } else if (action !== 'primary') deleteCapture(this.paths, p.capture_id)
    // A kill or revise was already closed `done` by the inbound pipeline: say nothing more, or the card would read "failed".
    // Closed by anything else (a sweep mid-run), a real result still reaches the card, as it always did.
    if (!ctx.ledger.finish(row.id, ok) && this.closedByOwner(row.id)) return
    ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: row.id,
          state: ok ? 'done' : 'failed',
          result: { ok, text, at: iso(ctx.clock.now()), ...(ran === false ? { ran } : {}) },
        }),
      )
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }

  private liveVersion(): string | undefined {
    try {
      const v = readFileSync(this.paths.liveVersion, 'utf8').trim()
      return v || undefined
    } catch {
      return undefined
    }
  }

  private async mintView(
    threadId: string,
    cap: CaptureT,
    server: CatalogServerT,
    toolName: string,
    resource: CatalogResourceT,
    caption: string | undefined,
  ): Promise<string> {
    const { ctx } = this
    const html = readPinnedHtml(this.paths, resource.html_sha256)
    if (!html) throw new AppToolError(`The approved app file is missing. ${appsFix()}`)
    const now = ctx.clock.now()
    const packed = await packResult(ctx, cap.result as McpCallToolResultT)
    if ('error' in packed)
      throw new AppToolError(
        packed.error === 'too_large'
          ? 'result too large for an app view'
          : 'The result could not be packed for the view.',
      )
    const page = await uploadAppPage(ctx, {
      html,
      csp: resource.csp,
      approvalKey: resource.approval_key,
      name: 'app.html',
    })
    writeAppMediaIndex(ctx, page, `${this.paths.resources}/${resource.html_sha256}.html`)
    const viewId = this.store.newViewId()
    const shown = iso(now)
    const until = iso(now + VIEW_CALL_WINDOW_MS)
    const view: AppViewT = {
      view_id: viewId,
      thread_id: threadId,
      label: resource.owner.label,
      server: sanitizeExternal(server.server, 120) || 'server',
      tool: toolName,
      resource_uri: resource.uri,
      approval_key: resource.approval_key,
      page: page.ref,
      csp: resource.csp,
      ...(resource.prefers_border !== undefined ? { prefers_border: resource.prefers_border } : {}),
      tool_input: cap.tool_input,
      ...('result' in packed ? { tool_result: packed.result } : { tool_result_media: packed.media }),
      calls_until: until,
      shown_at: shown,
    }
    const msg = viewMessage(ctx, view)
    if (caption) {
      msg.text = caption.slice(0, 280)
      msg.format = 'markdown'
    }
    const checked = Message.safeParse(msg)
    const problem = checked.success ? appMessageProblem(checked.data) : 'view does not fit the message schema'
    if (problem || !checked.success) throw new AppToolError(`The view could not be built (${problem}).`)
    touchThread(ctx, threadId)
    const frame = replyFrame(now, checked.data)
    // The active views of this resource in this thread that this one replaces. Listed before it is added, so two shown at the
    // same moment never close each other; closed only once it is sent or kept, so a failed one leaves the owner's page open.
    const older = this.store.activeViews({
      thread_id: threadId,
      server: server.server,
      source: server.source,
      resource_uri: resource.uri,
    })
    this.unshown.add(viewId)
    try {
      await sendRecorded(ctx, frame, () =>
        this.store.addView({
          view_id: viewId,
          thread_id: threadId,
          server: server.server,
          source: server.source,
          tool: toolName,
          resource_uri: resource.uri,
          approval_key: resource.approval_key,
          shown_at: shown,
          calls_until: until,
          state: 'active',
        }),
      )
    } catch (e) {
      // the owner never saw it; the capture stays for a retry
      if (!ctx.store.outboxGet(frame.id)) {
        // never queued: its message and its view row went with the queue's transaction, so there is nothing to undo
        if (e instanceof OutboxEnqueueError) {
          this.unshown.delete(viewId)
          throw new Error(
            `Nothing was shown: Talos could not save the view to send it (${e.message}). Wait a moment, then call app_show again with the same capture_id.`,
          )
        }
        await this.writeOrOwe('close a view that was not shown', () => {
          this.store.setViewState(viewId, 'closed')
          this.unshown.delete(viewId)
        })
        await this.writeOrOwe('remove its message', () => ctx.store.deleteMessage(checked.data.id))
        throw e
      }
      // kept in the outbox, which delivers it: showing it again would post it twice
      ctx.log.warn('app view kept for a later send', { error: (e as Error).message })
    }
    this.unshown.delete(viewId)
    // an older view's open reads end now with view_closed (revokeView's cleanup), and the stored state stays `superseded`
    for (const old of older)
      await this.writeOrOwe('close a replaced view', () =>
        this.revokeView(old, 'Replaced by a newer result.', 'superseded'),
      )
    deleteCapture(this.paths, cap.capture_id)
    return `shown (view ${viewId})`
  }

  /** `app_result` with ok:false: the agent declines a request it was told about. */
  async decline(requestId: string, text: string | undefined): Promise<string> {
    this.requireOn()
    const p = readPending(this.paths, requestId)
    if (!p) throw new AppToolError('No such app request is waiting.')
    // A tombstone, or a request past its deadline that the sweep has not reached yet, already has (or is about to get)
    // its one answer for the app: a late decline must not replace it, remove its tombstone or answer a second time.
    if (p.state === 'expired' || this.ctx.clock.now() > Date.parse(p.expires_at))
      throw new AppToolError('That app request already ended, so there is nothing to decline.')
    removePending(this.paths, requestId)
    this.store.updateRequest(requestId, { state: 'declined', resolved_at: iso(this.ctx.clock.now()) })
    this.failed(p.view_id, requestId, 'agent_declined', (text ?? 'The agent could not run this.').slice(0, 200))
    return 'declined'
  }

  listApps(): string {
    this.requireOn()
    const cat = this.catalog()
    if (!cat || cat.servers.length === 0)
      return say({
        mac: 'No apps are approved. The owner approves them with talos-app apps scan on the Mac.',
        linux: 'No apps are approved. The owner approves them with talos-app apps scan on this computer.',
        windows: "No apps are approved, and MCP apps can't be set up on a Windows PC yet.",
      })
    const lines: string[] = []
    const live = this.liveVersion()
    if (live && cat.claude_code_version && live !== cat.claude_code_version)
      lines.push(
        `Warning: scanned with Claude Code ${cat.claude_code_version}, this session runs ${live}. Run talos-app apps scan.`,
      )
    for (const s of cat.servers) {
      for (const r of s.resources) {
        const bound = s.tools.filter((t) => t.resource_uri === r.uri).map((t) => t.name)
        if (r.state !== 'approved') {
          lines.push(`${r.owner.label} (${s.server}): ${r.state}${r.reason ? ` - ${r.reason}` : ''}`)
          continue
        }
        const hasConn = hasLabelConnection(s, r)
        const parts = s.tools.map((t) => {
          const appOnly = t.visibility.length === 1 && t.visibility[0] === 'app'
          if (!t.visibility.includes('app')) return `${t.name}: not for apps`
          if (appOnly) {
            if (!hasConn)
              return `${t.name}: not supported (${s.direct?.type === 'stdio' ? 'local server' : 'this server type'})`
            return `${t.name}: direct (${s.direct?.auth === 'oauth' ? 'needs sign-in' : 'ready'}), ${tapRule(cat, s, t, hasConn, hasConn && this.pool.isPaused(s))}`
          }
          const rule = tapRule(cat, s, t, hasConn, hasConn && this.pool.isPaused(s))
          const note =
            !toolRunsWithoutTap(s, t) &&
            t.read_only === false &&
            t.destructive === false &&
            t.visibility.includes('app') &&
            /poll|refresh|stats/i.test(t.name)
              ? " (polls but isn't marked read-only)"
              : ''
          return `${t.name}: ${rule}${note}`
        })
        lines.push(
          `${r.owner.label} (${s.server}) shown by ${bound.join(', ') || 'no tool'}; tools an app may call: ${parts.join('; ')}${!hasConn && s.tools.some((t) => toolRunsWithoutTap(s, t)) ? '; labels not re-checked' : ''}`,
        )
      }
    }
    return lines.join('\n')
  }
}
