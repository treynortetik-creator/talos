// The hub socket on main's live bridge (docs/OPTION-C.md "The hub socket"). Worker-mode bridges connect here; this is
// the only place their frames reach the relay over the socket, so
// ordering, acks and the outbox stay in one process. The socket is 0600 in the 0700 data folder; each
// `hello` must also name a pid in the recorded worker pane's process group and the nonce the supervisor wrote.

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import {
  type Frame,
  HUB_MAX_LINE_BYTES,
  HUB_RPC_MAX_TEXT,
  type HubPermT,
  type HubRuleNoticeT,
  HubWorkerLine,
  isSpokenFollowUp,
  MAX_FRAME_BYTES,
  parseFrame,
  sdkNoteProblem,
  supervisorFresh,
  threadSessionMode,
} from '@talos-app/protocol'
import { inspectRuleFile, ruleFileNotice, ruleKillSwitchPath } from '../action-rule-asks.ts'
import { onBrowserUse } from '../browser/tool-wake.ts'
import {
  closeReplaced,
  noteSupersededTold,
  refuseCardLater,
  replacedInLedger,
  sendCard,
  supersededTold,
} from '../card-replace.ts'
import { CliLine, runCliOp } from '../cli-ops.ts'
import { settingsReadText } from '../config-propose/settings-read.ts'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import type { PublicKeyInfo } from '../keys.ts'
import { ownerIsAsked, restThreads } from '../memory-rest.ts'
import { nyxHeader } from '../nyx-agents/hub.ts'
import { removalsOf } from '../owed-removals.ts'
import { SHARE_ANSWER_MS } from '../page-share.ts'
import { wakeFleetLead } from '../peer/fleet-arrival.ts'
import { peerInProcessTree } from '../permission/always-tools.ts'
import { lockHolderPeer, recordedSupervisor } from '../permission/main-sdk-proof.ts'
import { NeedsYouNotices } from '../permission/needs-you-notice.ts'
import { workerScheduleTool } from '../schedules/worker-scope.ts'
import { configuredRuntime } from '../sdk-thread/default-runtime.ts'
import { hostedSdkWorker, liveSdkWorker } from '../sdk-thread/live-worker.ts'
import { MAIN_ASK_KEY, readMainLive } from '../sdk-thread/main-ask-proof.ts'
import { agentFolder } from '../secrets/files.ts'
import { noteShareMade, noteShareRevoked } from '../share/notice.ts'
import { stepJobsOf } from '../step-jobs/service.ts'
import { askSecret } from '../tools/request-secret.ts'
import { setInstructionsAs } from '../tools/thread-setup.ts'
import { runCreateThread } from '../tools/threads.ts'
import {
  ACK_WAIT_MS,
  type DurableResult,
  frameBytes,
  OutboxEnqueueError,
  REPLY_QUEUED_AFTER_MS,
  RelayRejectedError,
} from '../transport.ts'
import { workerStatusSent } from '../worker/busy-line.ts'
import { readNonce, WorkersReader, writeReady } from '../worker/files.ts'
import { plainPath, projectCheckMissing, readProjectCheck } from '../worker/project-settings.ts'
import type { WorkerStore } from '../worker/store.ts'
import { cliParityRefusal } from './cli-parity.ts'
import { type Conn, sameText } from './conn.ts'
import { onFirstRead } from './first-read.ts'
import { type HookHost, onNotify, onPermOver, onRule } from './hook-lines.ts'
import { LookNudges } from './look-nudge.ts'
import { peerRefused } from './peer-agent.ts'
import { peerPidField } from './peer-pid.ts'
import { recheckSettings } from './settings-recheck.ts'
import { type BoundSocket, listenOwned, unlinkIfBound } from './socket-bind.ts'
import { TurnEnds } from './turn-end.ts'
import { type FenceDeps, workerFrameProblem } from './worker-fence.ts'
import { dropPage, FILE_TOOLS, PROOF_REFUSED, runFileTool } from './worker-files.ts'

/** Frames a worker may hand the hub. */
export const HUB_OUT_TYPES = new Set(['reply', 'card.create', 'card.update', 'status', 'receipt'])
const DURABLE = new Set(['reply', 'card.create', 'card.update'])
const HELLO_WAIT_MS = 5_000
/** How long a thread session waits for the relay's word on its card (a reply: REPLY_QUEUED_AFTER_MS). Longer than the socket's own wait, shorter than OUT_TIMEOUT_MS. */
export const QUEUED_ANSWER_MS = ACK_WAIT_MS + 1000
/** How long an SDK allow waits for the runner's `perm_ack` before the card reads "no longer waiting". */
const SDK_ACK_MS = 10_000

/** Aborts when the connection closes. */
function goneSignal(c: Conn): AbortSignal {
  c.gone ??= new AbortController()
  return c.gone.signal
}

/** The process group of a pid, or undefined when it is gone. */
export function pgidOf(pid: number): number | undefined {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const n = Number(out.trim())
    return Number.isInteger(n) && n > 0 ? n : undefined
  } catch {
    return undefined
  }
}

export type HubServerOptions = {
  store: WorkerStore
  workers?: WorkersReader
  /** The live bridge's own key, public half (for `talos-app` commands that ask the bridge to sign: cli-ops.ts). */
  keyInfo?: () => PublicKeyInfo | undefined
  /** Test seam: process-group lookup. */
  pgidOf?: (pid: number) => number | undefined
}

export class HubServer {
  private server: Server | undefined
  /** The socket file this instance bound, as (dev, ino): a close removes the path only while it still is this file. */
  private bound: BoundSocket | undefined
  private conns = new Set<Conn>()
  private readonly workers: WorkersReader
  private readonly pgid: (pid: number) => number | undefined
  private readonly looks: LookNudges
  private readonly hooks: HookHost
  private readonly turnEnds: TurnEnds

  constructor(
    private readonly ctx: BridgeContext,
    private readonly o: HubServerOptions,
  ) {
    this.workers = o.workers ?? new WorkersReader(ctx.paths.home)
    ctx.needsYou ??= new NeedsYouNotices(ctx)
    this.pgid = o.pgidOf ?? pgidOf
    this.looks = new LookNudges(ctx)
    this.hooks = {
      ctx,
      write: (c, msg) => this.write(c, msg),
      proveAsker: (msg, what, peerPid) => this.proveAsker(msg, what, peerPid),
    }
    this.turnEnds = new TurnEnds(this.hooks, o.store)
  }

  get path(): string {
    return this.ctx.paths.hubSock
  }

  /** What the connected worker for this thread said it can do (an older worker says nothing: `[]`), or undefined with no connection. */
  featuresOf(thread: string): readonly string[] | undefined {
    for (const c of this.conns) if (c.thread === thread) return c.features ?? []
    return undefined
  }

  /** Open connections, welcomed or not. */
  get connections(): number {
    return this.conns.size
  }

  /** Threads with a welcomed worker connection. */
  connectedThreads(): string[] {
    return [...this.conns].flatMap((c) => (c.thread ? [c.thread] : []))
  }

  async start(): Promise<void> {
    if (this.server) return
    const p = this.path
    // its own folder, 0700 and a real folder (not a link to somewhere else), so the socket never sits in the watched home
    const dir = this.ctx.paths.hubDir
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`)
    chmodSync(dir, 0o700)
    // the live bridge took over bridge.pid before this runs, so a socket file left here is a dead bridge's
    if (existsSync(p) && lstatSync(p).isSocket()) unlinkSync(p)
    const server = createServer((sock) => this.onConn(sock))
    this.bound = await listenOwned(server, dir, p)
    server.on('error', (e) => this.ctx.log.warn('hub socket error', { error: e.message }))
    this.server = server
    this.ctx.log.info('hub socket up')
  }

  async close(): Promise<void> {
    const s = this.server
    const bound = this.bound
    this.server = undefined
    this.bound = undefined
    for (const c of this.conns) c.sock.destroy()
    this.conns.clear()
    if (s) await new Promise<void>((r) => s.close(() => r()))
    try {
      unlinkIfBound(this.path, bound)
    } catch {
      // gone already
    }
  }

  private onConn(sock: Socket) {
    const c: Conn = { sock, ...peerPidField(sock), buf: '' }
    this.conns.add(c)
    sock.setEncoding('utf8')
    const t = setTimeout(() => {
      if (!c.thread && !c.perm && !c.cli) sock.destroy()
    }, HELLO_WAIT_MS)
    sock.on('data', (chunk: string) => {
      c.buf += chunk
      if (c.buf.length > HUB_MAX_LINE_BYTES) {
        this.ctx.log.security('hub: oversized line, connection dropped', { thread: c.thread })
        sock.destroy()
        return
      }
      let nl = c.buf.indexOf('\n')
      while (nl >= 0) {
        const line = c.buf.slice(0, nl)
        c.buf = c.buf.slice(nl + 1)
        void this.onLine(c, line).catch((e) => {
          // A line that was already running when stop began wakes after the store closed and throws (a closed database); that is
          // the stop, not a fault, and an `error` here would be filed as a problem report.
          if (this.ctx.closing) this.ctx.log.warn('hub line ended by stop', { error: (e as Error).message })
          else this.ctx.log.error('hub line failed', { error: (e as Error).message })
        })
        nl = c.buf.indexOf('\n')
      }
    })
    sock.on('error', () => {})
    sock.on('close', () => {
      clearTimeout(t)
      this.conns.delete(c)
      // the hook died or was stopped (the owner answered at the Mac): its card closes. With `perm_over` the hook said it KNEW the prompt
      // had ended, which the relay takes as "answered elsewhere, nothing to raise again"; a plain close is a crash or a wait that ran out.
      c.perm?.abort(c.permOver ? 'prompt_over' : undefined)
      c.permAck?.(false)
      c.gone?.abort()
      dropPage({ ctx: this.ctx }, c)
    })
  }

  private write(c: Conn, msg: Record<string, unknown>) {
    if (!c.sock.destroyed) c.sock.write(`${JSON.stringify(msg)}\n`)
  }

  private refuse(c: Conn, code: string, message: string) {
    this.ctx.log.security('hub: hello refused', { code })
    this.write(c, { t: 'refused', code, message })
    c.sock.end()
  }

  private async onLine(c: Conn, line: string) {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return c.thread ? undefined : this.refuse(c, 'bad_frame', 'not JSON')
    }
    const kind = typeof raw === 'object' && raw !== null ? (raw as { t?: unknown }).t : undefined
    // the Notification hook's one line (a kind and who asks, never the notification's text), before the worker lines
    if (kind === 'notify') return onNotify(this.hooks, c, raw)
    if (kind === 'turn_end') return this.turnEnds.onLine(c, raw) // at the end of a terminal thread's turn: does a message wait?
    if (kind === 'first_read')
      // a resting SDK thread's turn is to start with what waits for it (first-read.ts)
      return onFirstRead(
        {
          ctx: this.ctx,
          store: this.o.store,
          write: (conn, msg) => this.write(conn, msg),
          prove: (thread, nonce) => this.proveSdkThread(thread, nonce, c.peer_pid, 'first read'),
        },
        c,
        raw,
      )
    if (kind === 'cli') return this.onCli(c, raw) // a `talos-app` command asks for one named operation (cli-ops.ts)
    if (kind === 'nyx_header') return this.onNyxHeader(c, raw)
    if (kind === 'browser_use') return onBrowserUse(this.ctx, c, raw) // a browser tool call: Chrome stays up until it closes
    const m = HubWorkerLine.safeParse(raw)
    if (!m.success) return c.thread ? undefined : this.refuse(c, 'bad_frame', 'not a hub line')
    const msg = m.data
    if (msg.t === 'perm') return this.onPerm(c, msg)
    if (msg.t === 'perm_over') return onPermOver(this.hooks, c, msg)
    if (msg.t === 'perm_ack') return void (c.permId === msg.id && c.permAck?.(msg.taken))
    if (msg.t === 'ask_rule' || msg.t === 'rule_take') return onRule(this.hooks, c, msg)
    if (msg.t === 'rule_notice') return this.onRuleNotice(c, msg)
    if (msg.t === 'hello') {
      if (c.thread) return // one hello per connection
      const why = this.checkHello(msg, c.peer_pid)
      if (why) return this.refuse(c, why.code, why.message)
      c.thread = msg.thread_id
      c.proof = { pid: msg.pid, nonce: msg.nonce }
      c.features = msg.features ?? []
      try {
        writeReady(this.ctx.paths.home, {
          v: 1,
          thread_id: msg.thread_id,
          pid: msg.pid,
          ...(msg.session_id ? { session_id: msg.session_id } : {}),
          at: new Date(this.ctx.clock.now()).toISOString(),
        })
      } catch (e) {
        this.ctx.log.warn('hub: ready file not written', { error: (e as Error).message })
      }
      this.ctx.log.info('hub: thread session connected', { thread: msg.thread_id })
      this.write(c, { t: 'welcome', thread_id: msg.thread_id })
      try {
        this.ctx.workerHello?.(msg.thread_id)
        wakeFleetLead(this.ctx, this.o.store, msg.thread_id)
      } catch (e) {
        this.ctx.log.warn('hub: hello not passed on to the router', { error: (e as Error).message })
      }
      return
    }
    if (!c.thread) return this.refuse(c, 'unauthorized', 'say hello first')
    if (msg.t === 'rpc') return this.onRpc(c, c.thread, msg)
    const frameId = typeof msg.frame.id === 'string' ? msg.frame.id.slice(0, 64) : ''
    const r = await this.onOut(c.thread, msg.frame)
    // a status is answered either way: the worker's set_status waits for it to say "not sent" when the app is away
    if (DURABLE.has(String(msg.frame.type)) || msg.frame.type === 'status' || !r.ok)
      this.write(c, {
        t: 'ack',
        frame_id: frameId,
        state: r.ok ? r.state : 'refused',
        ...(r.ok ? {} : { code: r.code, message: r.message.slice(0, 300) }),
      })
  }

  /**
   * A thread session asks for one of its tools. The thread is the one this connection proved at `hello`; nothing in the request
   * can name another. Always answered, so the worker never waits on silence.
   */
  private async onRpc(c: Conn, thread: string, msg: { id: string; tool: string; args: Record<string, unknown> }) {
    const { ctx } = this
    const noOwnSession = (t: string) =>
      `Thread "${t}" no longer has its own session; the main session handles it now. Stop here.`
    const answer = (ok: boolean, text: string) =>
      this.write(c, { t: 'rpc_result', id: msg.id, ok, text: text.slice(0, HUB_RPC_MAX_TEXT) })
    const tell = (r: { ok: boolean; text: string }) => answer(r.ok, r.text)
    const proven = () => !!c.proof && !this.checkWorkerProof({ thread_id: thread, ...c.proof }, c.peer_pid, 'session')
    // Its files and pages (R0754 step 1b): the session holds no key, so the bridge sends them as the thread this connection proved.
    if (FILE_TOOLS.has(msg.tool)) {
      return tell(
        await runFileTool(
          {
            ctx,
            hasKey: () => Boolean(this.o.keyInfo?.()),
            prove: () => (proven() ? null : 'not_owner'),
          },
          c,
          thread,
          msg.tool,
          msg.args,
        ),
      )
    }
    // Screen consent: the session hands over only the Mac's opaque id for an app it measured; the main bridge asks the Mac
    // what that app is, so nothing the session sends can name the app on the owner's card.
    if (msg.tool === 'screen_ask') {
      const ask = typeof msg.args.ask === 'string' && /^[A-Za-z0-9_-]{22,64}$/.test(msg.args.ask) ? msg.args.ask : null
      const hint = typeof msg.args.app === 'string' ? msg.args.app.slice(0, 80) : 'That app'
      if (!ask) return answer(false, 'screen_ask needs the id the Mac gave. Nothing was asked.')
      if (!ctx.screenConsent)
        return answer(
          false,
          `${hint} isn't on this Mac's allowed list yet, and the main bridge can't ask the owner right now. Nothing was done.`,
        )
      try {
        return tell(await ctx.screenConsent.ask(ask, hint))
      } catch (e) {
        ctx.log.warn('hub: screen_ask failed', { error: (e as Error).message })
        return answer(false, `The main bridge could not ask the owner: ${(e as Error).message}`.slice(0, 300))
      }
    }
    // The settings cards: the thread is the one this connection proved, never one the request names. The proposal is judged as the
    // thread's own (its fields only, the card in its thread), by the same service that judges main's.
    if (msg.tool === 'settings_read' || msg.tool === 'job_steps') {
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return answer(false, noOwnSession(thread))
      if (msg.tool === 'job_steps') return tell(stepJobsOf(ctx).run(thread, msg.args))
      return answer(true, settingsReadText(ctx, thread))
    }
    if (msg.tool === 'config_propose') {
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return answer(false, noOwnSession(thread))
      if (!ctx.configProposals)
        return answer(false, 'Settings proposals are not available on the main bridge right now.')
      if (msg.args.thread_id !== thread)
        return answer(
          false,
          `This session belongs to thread "${thread}" and can only propose into it. Nothing was proposed.`,
        )
      try {
        return tell(await ctx.configProposals.propose(msg.args, { scope: thread }))
      } catch (e) {
        ctx.log.warn('hub: config_propose failed', { error: (e as Error).message })
        return answer(false, `The main bridge could not run config_propose: ${(e as Error).message}`.slice(0, 300))
      }
    }
    // A private card for a password or key: asked as the thread this connection proved, its agent and its folder from the same proof,
    // never from the request. A fleet lead and a thread that lost its own session are refused.
    if (msg.tool === 'request_secret') {
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return answer(false, noOwnSession(thread))
      try {
        const agent = ctx.config.thread(thread)?.name ?? thread
        const id = typeof msg.args.call_id === 'string' ? msg.args.call_id.slice(0, 64) : ''
        c.secretWaits ??= new Map()
        c.secretStopped ??= new Set()
        const { secretWaits: waits, secretStopped: stopped } = c
        // The session's Stop: its call ended but the connection did not. It names the call (an id its worker made), never only the key's
        // name, so a second call for the same name or a late stop cannot hit another call. It stops the WAITING only: the card stays, the
        // owner can still answer, and the outcome reaches the agent as one note. A stop that comes first is remembered for its request.
        // An older main without this treats the line as a request with no name and no reason and refuses it: no card is raised for it.
        if (msg.args.stop === true) {
          if (id === '') return answer(false, 'stop needs a call id')
          waits.get(id)?.abort()
          if (stopped.size >= 100) stopped.delete(stopped.values().next().value as string)
          stopped.add(id)
          return answer(true, 'stopped')
        }
        const mine = new AbortController()
        if (id !== '') {
          if (stopped.delete(id)) mine.abort()
          else waits.set(id, mine)
        }
        const gone = goneSignal(c)
        const onGone = () => mine.abort()
        gone.addEventListener('abort', onGone, { once: true })
        try {
          return tell(
            await askSecret(ctx, { threadId: thread, agentKey: agentFolder(thread), agent }, msg.args, mine.signal),
          )
        } finally {
          gone.removeEventListener('abort', onGone)
          if (waits.get(id) === mine) waits.delete(id)
        }
      } catch (e) {
        ctx.log.warn('hub: request_secret failed', { error: (e as Error).message })
        return answer(false, 'The main bridge could not ask for the key. Nothing was asked.')
      }
    }
    // Slack replies (#1812): the thread is the one this connection proved; the record, the card and the send are main's.
    if (msg.tool === 'slack_reply' || msg.tool === 'slack_whoami') {
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return answer(false, noOwnSession(thread))
      const r = (await ctx.slackReply?.rpc(thread, msg.tool, msg.args)) ?? {
        ok: false,
        text: `${msg.tool} is not available on the main bridge right now.`,
      }
      return answer(r.ok, r.text)
    }
    // A share link: main makes the card and the link. The call can name a file main reads, so the session is proved again, as for its files.
    if (msg.tool === 'share_page') {
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return answer(false, noOwnSession(thread))
      if (!proven()) return answer(false, PROOF_REFUSED)
      if (msg.args.thread_id !== thread || !ctx.pageShare)
        return answer(false, 'share_page works only for its own thread.')
      try {
        const from = Date.now()
        // hung up, or past the time it waits (RPC_TIMEOUT_BY_TOOL): the answer then comes as a note
        const gone = () => !this.conns.has(c) || Date.now() - from > SHARE_ANSWER_MS
        return tell(await ctx.pageShare.run(thread, msg.args, gone))
      } catch (e) {
        return answer(false, `Nothing was shared: ${(e as Error).message}`.slice(0, 300))
      }
    }
    // Setting up its sub-threads: the same tools Main has, run as the thread this connection proved (never one the request names).
    if (msg.tool === 'create_thread' || msg.tool === 'set_thread_instructions') {
      if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return answer(false, noOwnSession(thread))
      try {
        const r =
          msg.tool === 'create_thread'
            ? await runCreateThread(ctx, msg.args, thread)
            : await setInstructionsAs(ctx, msg.args, thread)
        return answer(!r.isError, r.content.map((c) => ('text' in c ? c.text : '')).join('\n'))
      } catch (e) {
        ctx.log.warn('hub: thread setup failed', { tool: msg.tool, error: (e as Error).message })
        return answer(false, `The main bridge could not run ${msg.tool}: ${(e as Error).message}`.slice(0, 300))
      }
    }
    // Switched back to shared since its hello: main owns its jobs again. Finishing a run the session already claimed still lands (like
    // a card.update): the run would otherwise sit open until it timed out, and the owner would be told the agent never reported.
    if (msg.tool !== 'schedule_run_done' && threadSessionMode(ctx.config.config, thread) !== 'dedicated')
      return answer(
        false,
        `Thread "${thread}" no longer has its own session; the main session handles its schedules now. Stop here.`,
      )
    if (!ctx.schedules) return answer(false, 'Schedules are not available on the main bridge right now.')
    try {
      const r = await workerScheduleTool(
        {
          schedules: ctx.schedules,
          store: this.o.store,
          thread,
          now: () => ctx.clock.now(),
          kv: { get: (k) => ctx.store.kvGet(k), set: (k, v) => ctx.store.kvSet(k, v) },
        },
        msg.tool,
        msg.args,
      )
      answer(r.ok, r.text)
    } catch (e) {
      ctx.log.warn('hub: schedule tool failed', { tool: msg.tool.slice(0, 40), error: (e as Error).message })
      answer(false, `The main bridge could not run ${msg.tool.slice(0, 40)}: ${(e as Error).message}`.slice(0, 300))
    }
  }

  /**
   * A PermissionRequest hook asks for a card (docs/CLAUDE-CODE.md C3.9). With `thread_id` it must prove it is that thread's
   * session exactly as `hello` does (nonce, and a pid inside the recorded pane's process group); the card then goes to that
   * thread and nowhere else. Without one it is the main session's, and the card goes to the default thread. Every refusal is
   * answered `none`, which leaves the prompt at the Mac. One request per connection; the connection closing closes the card.
   */
  private async onPerm(c: Conn, msg: HubPermT) {
    const answer = (
      decision: 'allow' | 'deny' | 'answer' | 'none',
      reason: string,
      note?: string,
      session?: { hash: string },
      answers?: Record<string, string>,
      choices?: Record<string, number>,
      cardId?: string,
    ) => {
      // the owner's note goes with a deny only, and "for this session" with an allow only; an older hook ignores the extra keys
      this.write(c, {
        t: 'perm_result',
        id: msg.id,
        decision,
        reason: reason.slice(0, 300),
        ...(decision === 'deny' && note ? { note } : {}),
        ...(decision === 'allow' && session ? { session: true, session_hash: session.hash } : {}),
        ...(decision === 'allow' && msg.opens !== undefined ? { opens: true } : {}),
        ...(decision === 'answer' && answers ? { answers, ...(choices ? { choices } : {}) } : {}),
        ...(decision === 'none' && cardId ? { card_id: cardId } : {}),
      })
      // an sdk allow keeps the connection until the runner says whether the ask took it (settled by `perm_ack`, the close or the clock)
      if ((decision === 'allow' || decision === 'answer') && ack) void ack.afterAllow().then(() => c.sock.end())
      else c.sock.end()
    }
    if (c.perm || c.thread) return // one request per connection, and a worker's own connection never carries one
    const ac = new AbortController()
    c.perm = ac
    c.permId = msg.id
    if (this.ctx.mode !== 'live') return answer('none', 'not_live')
    const refused =
      msg.sdk === true
        ? (sdkNoteProblem(msg.note) ?? sdkNoteProblem(msg.note_once) ?? this.proveSdkAsker(msg, c.peer_pid))
        : this.proveAsker(msg, 'permission request', c.peer_pid)
    if (refused) return answer('none', refused)
    const ack = msg.sdk === true ? this.armAck(c) : undefined
    const r = await this.ctx.permission.onHookRequest(
      {
        ...(msg.sdk === true
          ? {
              sdk: true as const,
              ...(typeof msg.note === 'string' ? { note: msg.note } : {}),
              ...(typeof msg.note_once === 'string' ? { note_once: msg.note_once } : {}),
              ...(msg.default_to_no ? { default_no: true as const } : {}),
              ...(msg.ask_again ? { ask_again: true as const } : {}),
              ...(msg.opens !== undefined ? { opens: msg.opens } : {}),
              ...(ack ? { ack: ack.wait } : {}),
            }
          : {}),
        ...(msg.thread_id !== undefined ? { thread: msg.thread_id } : {}),
        tool_name: msg.tool_name,
        tool_input: msg.tool_input,
        ...(msg.pid !== undefined ? { pid: msg.pid } : {}),
        // the kernel's word for who is at the other end, for the proof of Main's scope (permission/always-tools.ts); never the hook's own
        ...(msg.thread_id === undefined && c.peer_pid !== undefined ? { peer_pid: c.peer_pid } : {}),
        ...(msg.cwd !== undefined ? { cwd: msg.cwd } : {}),
        ...(msg.permission_mode !== undefined ? { mode: msg.permission_mode } : {}),
        ...(msg.suggest !== undefined ? { suggest: msg.suggest } : {}),
        ...(msg.answer_files ? { answer_files: true as const } : {}),
        // the call this prompt is for, when the hook tied it to exactly one PreToolUse record of its own session (relay.ts watchResult)
        ...(msg.session_id !== undefined ? { session_id: msg.session_id } : {}),
        ...(msg.tool_use_id !== undefined ? { tool_use_id: msg.tool_use_id } : {}),
        ...(msg.agent_id !== undefined ? { agent_id: msg.agent_id } : {}),
        ...(msg.transcript_path !== undefined ? { transcript_path: msg.transcript_path } : {}),
      },
      ac.signal,
    )
    if (!ac.signal.aborted)
      answer(
        r.decision,
        r.reason,
        r.note,
        r.session && r.session_hash ? { hash: r.session_hash } : undefined,
        r.answers,
        r.choices,
        r.card_id,
      )
  }

  /**
   * A `talos-app` command asks the bridge to do ONE named operation and sign it (cli-ops.ts). One line per connection; always
   * answered, so the command never waits on silence.
   */
  private async onCli(c: Conn, raw: unknown) {
    if (c.perm || c.thread || c.cli) return
    c.cli = true
    const id = typeof (raw as { id?: unknown }).id === 'string' ? String((raw as { id: string }).id).slice(0, 64) : ''
    const answer = (ok: boolean, code: string, message: string) => {
      this.write(c, { t: 'cli_result', id, ok, code, message })
      c.sock.end()
    }
    const m = CliLine.safeParse(raw)
    if (!m.success) return answer(false, 'bad_frame', 'not a command line')
    const r0 = m.data as Record<string, unknown>
    // a thread session proves itself with all three, as for `perm`; a piece of the proof, a session or a folder is no shape we ship
    const named = [m.data.thread_id, m.data.pid, m.data.nonce]
    if (
      ['session_id', 'cwd'].some((k) => k in r0) ||
      (named.some((x) => x !== undefined) && named.some((x) => x === undefined))
    ) {
      this.ctx.log.security('hub: command line refused', { code: 'bad_frame' })
      return answer(false, 'bad_frame', 'a command line names a thread only with its pid and nonce')
    }
    if (this.ctx.mode !== 'live') return answer(false, 'not_live', 'this bridge is not live')
    const { ctx } = this
    let caller: { thread: string; frameProblem(f: Frame): { code: string; message: string } | undefined } | undefined
    if (m.data.thread_id !== undefined) {
      const thread = m.data.thread_id
      // the proof of a thread session (nonce and pid in its pane), as its hello needs; a command asks for no settings folder check
      const why = this.checkWorkerProof(
        { thread_id: thread, pid: m.data.pid as number, nonce: m.data.nonce as string },
        c.peer_pid,
        'session',
      )
      if (why) {
        this.ctx.log.security('hub: command line refused', { code: why.code, thread })
        return answer(false, 'not_owner', 'this session could not be shown to be that thread')
      }
      caller = { thread, frameProblem: (f) => workerFrameProblem(f, thread, this.fenceDeps()) }
    }
    const result = await runCliOp(
      {
        http: ctx.http,
        devices: ctx.devices,
        revokeDevice: (id) => removalsOf(ctx).revoke(id),
        keyInfo: () => this.o.keyInfo?.(),
        settingsLocked: () => ctx.config.config.settings_lock === true,
        parity: (op, args, o) => cliParityRefusal(ctx, op, args, o),
        now: () => ctx.clock.now(),
        ...(caller ? { caller } : {}),
        // trust assumption: a caller with no session proof that says it is a terminal is believed (a tty can be faked, as in agent-cli.ts); a proven thread session never is
        ...(m.data.terminal === true && !caller ? { terminal: true } : {}),
        peerIsAgent: () => peerRefused(c.peer_pid),
        shareMade: (id, label) => noteShareMade(ctx, id, label),
        shareRevoked: (id) => noteShareRevoked(ctx, id),
        noteForAgent: (id, text) => ctx.store.kvSet(`agent_later:${id}`, text),
        threadProblem: (thread) => {
          const t = ctx.config.thread(thread)
          if (!t) return `Unknown thread "${thread}". Nothing was posted.`
          if (t.archived)
            return `Thread "${thread}" is archived, so the owner would not see this there. Nothing was posted.`
          return undefined
        },
        sendDurable: (f) => ctx.transport.sendDurable(f),
        ...(ctx.slackBots ? { slackBots: ctx.slackBots } : {}),
        restBrowser: async () => !ownerIsAsked(ctx) && ((await ctx.browser?.rest()) ?? false),
        wakeBrowser: () => ctx.browser?.wake(),
        restThreads: () => restThreads(ctx),
        uploadFile: (path, o) => ctx.media.upload(path, { ...o, sender: { worker: false } }),
      },
      m.data.id,
      m.data.op,
      m.data.args,
    )
    this.write(c, result)
    c.sock.end()
  }

  /** A Nyx headersHelper asks for its agent's header (nyx-agents/hub.ts). One line per connection; always answered. */
  private async onNyxHeader(c: Conn, raw: unknown) {
    if (c.perm || c.thread || c.cli) return
    c.cli = true
    const mainPids = () => this.ctx.permission.sessionPids
    this.write(c, await nyxHeader({ ctx: this.ctx, workers: this.workers, mainPids }, c.peer_pid, raw))
    c.sock.end()
  }

  /**
   * The project settings the session loads, again at every request, from the folders its start recorded: a file changed mid-session gets
   * no card (the prompt stays with the session, the safe side) and the owner a line. This stops only an honest asker (a hijacked one never
   * asks): the start's check and the clean environment are the controls.
   */
  private settingsRefusal(
    thread: string,
    what: string,
    runtime: 'pane' | 'sdk',
    platform = process.platform,
  ): string | null {
    const check = readProjectCheck(this.ctx.paths.home, thread)
    // The Swift pane launcher does not write a project check. A record that exists must still be readable.
    if (!check && runtime === 'pane' && platform === 'darwin' && projectCheckMissing(this.ctx.paths.home, thread))
      return null
    const settingsWhy = check
      ? recheckSettings(check)
      : thread === MAIN_ASK_KEY
        ? "Main's settings folders could not be read when it started"
        : 'this session has no readable folder check (restart the thread to check its folder)'
    if (!settingsWhy) return null
    this.ctx.log.security(`hub: ${what} refused`, { code: 'project_settings', thread })
    this.tellProjectSettings(thread, settingsWhy)
    return 'project_settings'
  }

  /**
   * The connection waits for the SDK runner's `perm_ack`: `wait` is a promise of whether the ask took the answer. A close or the ack settles
   * it at any time, but the clock runs only from the moment the hub writes the allow (`afterAllow`): an owner who taps late is not
   * judged by how long the card waited for the tap. After ten seconds with no ack the answer counts as not taken.
   */
  private armAck(c: Conn): { wait: () => Promise<boolean>; afterAllow: () => Promise<boolean> } {
    let settle: (taken: boolean) => void = () => {}
    const p = new Promise<boolean>((r) => {
      settle = r
    })
    let timer: unknown
    c.permAck = (taken) => {
      if (timer !== undefined) this.ctx.clock.clearTimeout(timer)
      settle(taken)
    }
    return {
      wait: () => p,
      afterAllow: () => {
        timer ??= this.ctx.clock.setTimeout(() => settle(false), SDK_ACK_MS)
        return p
      },
    }
  }

  /**
   * WHO is asking, for a hook's one-shot request (`perm`, `ask_rule`, `rule_take`): with `thread_id` it must prove it is that
   * thread's session exactly as `hello` does, and that session's project settings are checked again; without one it is the main
   * session's, which shows no nonce. Returns the refusal code, or null.
   */
  private proveAsker(
    msg: { thread_id?: string; pid?: number; nonce?: string },
    what: string,
    peerPid: number | undefined,
  ): string | null {
    if (msg.thread_id !== undefined) {
      const why =
        msg.pid === undefined || msg.nonce === undefined
          ? { code: 'not_owner', message: 'a thread session names its pid and nonce' }
          : this.checkWorkerProof({ thread_id: msg.thread_id, pid: msg.pid, nonce: msg.nonce }, peerPid, 'pane-hook')
      if (why) {
        this.ctx.log.security(`hub: ${what} refused`, { code: why.code, thread: msg.thread_id })
        return why.code
      }
      return this.settingsRefusal(msg.thread_id, what, 'pane')
    } else if (msg.nonce !== undefined) {
      // a main-session hook has no nonce to show; one that sends one is not the shape of anything we ship
      return 'bad_frame'
    }
    return null
  }

  /**
   * The SDK runner asks for a thread that has no pane (`sdk: true`). A tool child of the SDK session inherits the worker nonce, so the nonce
   * alone proves nothing: the connection must also come from the supervisor's own process (the kernel's peer pid equals the pid in
   * workers.json, or the live holder of supervisor.lock: the Mac helper; a peer that cannot be read is refused), the thread must run on the SDK and have its own session, the supervisor must be
   * alive, no pane may be recorded (a pane session proves itself by its pane group, `proveAsker`), the nonce must match, and the project
   * settings are checked as for a pane session. The card goes to that thread only.
   */
  private proveSdkAsker(msg: { thread_id?: string; nonce?: string }, peer: number | undefined): string | null {
    const thread = msg.thread_id
    const what = 'sdk permission request'
    if (msg.nonce === undefined) {
      this.ctx.log.security(`hub: ${what} refused`, { code: 'not_owner', ...(thread ? { thread } : {}) })
      return 'not_owner'
    }
    if (thread === undefined) return this.proveSdkMain(msg.nonce, peer)
    return this.proveSdkThread(thread, msg.nonce, peer, what) ?? this.settingsRefusal(thread, what, 'sdk')
  }

  /** The proof itself, for whatever the supervisor asks as this thread's host: null when it stands. */
  private proveSdkThread(thread: string, given: string, peer: number | undefined, what: string): string | null {
    const { ctx } = this
    const refuse = (code: string) => {
      ctx.log.security(`hub: ${what} refused`, { code, thread })
      return code
    }
    if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return refuse('not_owner')
    const entry = ctx.config.config.threads.find((t) => t.id === thread)
    if (!entry || configuredRuntime(ctx.config.config, entry, ctx.config.sdkDefault) !== 'sdk')
      return refuse('not_owner')
    // A live supervisor.lock holder (the Mac helper, which hosts the thread's agent) stands for the supervisor, as for Main's ask
    const worker = liveSdkWorker(ctx.paths.home, thread, ctx.clock.now(), lockHolderPeer(ctx.paths.home, peer))
    if (worker.refusal) return refuse(worker.refusal)
    if (peer === undefined || peer !== worker.supervisor) return refuse('not_owner')
    const nonce = readNonce(ctx.paths.home, thread)
    if (!nonce || !sameText(nonce, given)) return refuse('not_owner')
    return null
  }

  /**
   * Main's own SDK ask (`sdk: true`, no thread_id). Main is not a dedicated thread, so the thread checks do not apply; what stands in for
   * them: the supervisor's SDK host is running Main now (its live record exists: what runs, never what the config says), the connection
   * comes from the supervisor's own process (the kernel's peer pid equals the pid in workers.json, whose heartbeat is fresh, or the live holder of supervisor.lock: the Mac helper), Main's own
   * nonce from that record matches (a thread's nonce is never read here), and the start's settings record passes the same check as a
   * thread's (a refusal is told to the owner in the default thread). The card goes to the default thread, as any Main card does.
   */
  private proveSdkMain(nonce: string, peer: number | undefined): string | null {
    const { ctx } = this
    const refuse = (code: string) => {
      ctx.log.security('hub: sdk permission request refused', { code, main: true })
      return code
    }
    const live = readMainLive(ctx.paths.home)
    if (!live) return refuse('not_owner')
    if (peer === undefined) return refuse('not_owner')
    // A live supervisor.lock holder (the Mac helper, `supervise`) is Main's asker with or without workers.json; others need its pid
    const supervisor = lockHolderPeer(ctx.paths.home, peer) ?? recordedSupervisor(ctx.paths.home, ctx.clock.now())
    if (supervisor === undefined) return refuse('worker_unavailable')
    if (peer !== supervisor) return refuse('not_owner')
    if (!sameText(live.nonce, nonce)) return refuse('not_owner')
    return this.settingsRefusal(MAIN_ASK_KEY, 'sdk permission request from Main', 'sdk')
  }

  /** The (file, content) pairs the owner was told about: one notice each until the file changes (a restart forgets; the hook asks again then). */
  private readonly ruleFilesTold = new Set<string>()
  /** When notices were posted: at most 3 an hour, however many files change. */
  private ruleNoticeAt: number[] = []

  /**
   * The kit's action-rules hook says it could not read a rule file and is asking (denying, unattended) about every call. That is
   * only a request to LOOK: this reads the named rule file itself (the agent's starter file or the owner's own, never a path from
   * the hook), hashes it itself, and posts only if `action-rules.py test` finds it broken. Then ONE line to the owner's thread per
   * file and content, at most 3 an hour, in words written here from what this found (the line is its own too), never the hook's own
   * text. Proof of who asks is as for `perm`; every answer is `none` (nothing here approves anything). `told` only once the line
   * is posted; `failed` when it could not be (the hook asks again later).
   */
  private async onRuleNotice(c: Conn, msg: HubRuleNoticeT) {
    const answer = (reason: string) => {
      this.write(c, { t: 'rule_result', id: msg.id, decision: 'none', reason: reason.slice(0, 120) })
      c.sock.end()
    }
    if (c.perm || c.thread) return
    if (this.ctx.mode !== 'live') return answer('not_live')
    const refused = this.proveAsker(msg, 'action rule notice', c.peer_pid)
    if (refused) return answer(refused)
    const seen = await inspectRuleFile(msg.file)
    if (seen.state === 'unknown') return answer('unknown')
    if (seen.state === 'fine') return answer('fine')
    const now = this.ctx.clock.now()
    const key = `${msg.file}:${seen.hash}`
    if (this.ruleFilesTold.has(key)) return answer('dup')
    this.ruleNoticeAt = this.ruleNoticeAt.filter((t) => now - t < 3_600_000)
    if (this.ruleNoticeAt.length >= 3) return answer('capped')
    if (this.ruleFilesTold.size >= 200) this.ruleFilesTold.clear()
    this.ruleFilesTold.add(key) // taken before the post, so a second notice at the same moment is a dup
    this.ruleNoticeAt.push(now)
    const offPath = ruleKillSwitchPath() // the kit's switch for THIS agent folder, worked out here, not taken from the hook
    const text = ruleFileNotice({
      file: msg.file,
      ...(seen.line !== undefined ? { line: seen.line } : {}),
      ...(msg.unattended !== undefined ? { unattended: msg.unattended } : {}),
      ...(offPath ? { offPath } : {}),
    })
    try {
      await postSystemNotice(this.ctx, text)
    } catch (e) {
      this.ruleFilesTold.delete(key) // not posted: the hook is told so, and tries again
      this.ruleNoticeAt.pop()
      this.ctx.log.warn('hub: rule file notice not posted', { error: (e as Error).message })
      return answer('failed')
    }
    answer('told')
  }

  /** Per thread: the reason last told, and when lines were posted (one line per reason, at most 3 an hour). */
  private readonly settingsTold = new Map<string, { why: string; at: number[] }>()

  private tellProjectSettings(thread: string, why: string) {
    const now = this.ctx.clock.now()
    const told = this.settingsTold.get(thread) ?? { why: '', at: [] }
    told.at = told.at.filter((t) => now - t < 3_600_000)
    if (told.why === why || told.at.length >= 3) return
    told.why = why
    told.at.push(now)
    this.settingsTold.set(thread, told)
    // Main's line goes to the default thread, in Main words (its own `_main` key keeps its rate limit apart from any thread's)
    const main = thread === MAIN_ASK_KEY
    const text = main
      ? `Main's session asked for a permission, and it was not sent to your phone: ${plainPath(why)}. Then restart Main.`
      : `This thread's session asked for a permission, and it was not sent to your phone: ${plainPath(why)}. Then restart the thread's session.`
    void postSystemNotice(this.ctx, text, main ? {} : { thread: threadRef(this.ctx, thread) }).catch((e) =>
      this.ctx.log.warn('hub: project settings notice not posted', { error: (e as Error).message }),
    )
  }

  /** null when the hello is good, else why not. */
  checkHello(
    h: { thread_id: string; pid: number; nonce: string },
    peerPid: number | undefined,
  ): { code: string; message: string } | null {
    const why = this.checkWorkerProof(h, peerPid, 'hello')
    if (why) this.looks.maybe(h, this.workers.read()) // a session the record cannot place: the supervisor is asked to look, never told
    return why
  }

  /**
   * The proof a thread session gives: live bridge, a dedicated thread, a fresh supervisor, a recorded pane, the supervisor's
   * nonce, and a pid in that pane's process group. A `hello` also refuses a second connection for the thread; a hook's request
   * is made while the worker's own connection is up, so it does not.
   *
   * On the Mac the app writes workers.json and the helper (the live holder of supervisor.lock) runs the SDK agents, so a stale file does
   * not mean the agent is gone: an SDK thread's child that is proven to be the helper's (`hostedEntry`) then stands for the recorded pane.
   * A pane hook gets no such way in: an SDK thread's permission requests come from the supervisor (`proveSdkAsker`).
   *
   * The process group has one exception, for a `hello` alone: the tool server of an agent that is not Claude (`agentToolServer`).
   */
  private checkWorkerProof(
    h: { thread_id: string; pid: number; nonce: string },
    peerPid: number | undefined,
    kind: 'hello' | 'session' | 'pane-hook',
  ): { code: string; message: string } | null {
    const { ctx } = this
    if (ctx.mode !== 'live') return { code: 'worker_unavailable', message: 'this bridge is not live' }
    if (threadSessionMode(ctx.config.config, h.thread_id) !== 'dedicated')
      return { code: 'not_owner', message: `thread ${h.thread_id} does not have its own session` }
    const file = this.workers.read()
    const fresh = supervisorFresh(file, ctx.clock.now())
    const entry = fresh ? file?.threads[h.thread_id] : kind === 'pane-hook' ? undefined : this.hostedEntry(h.thread_id)
    if (!fresh && !entry)
      return {
        code: 'worker_unavailable',
        message: 'the desktop supervisor is not running, or its record is out of date',
      }
    if (!entry || entry.pane_pid <= 0)
      return { code: 'not_owner', message: `no worker is recorded for thread ${h.thread_id}` }
    const nonce = readNonce(ctx.paths.home, h.thread_id)
    if (!nonce || !sameText(nonce, h.nonce)) return { code: 'not_owner', message: 'wrong nonce' }
    const grouped = this.pgid(h.pid) === entry.pane_pid
    const byParents = !grouped && kind === 'hello' && this.agentToolServer(h, peerPid, entry.pane_pid)
    if (!grouped && !byParents)
      return { code: 'not_owner', message: 'the reported process is outside the recorded pane group' }
    if (kind === 'pane-hook') {
      // Claude Code runs hooks in a separate session. Their socket peer must trace back to the process in the pane.
      if (!peerInProcessTree(peerPid, h.pid))
        return { code: 'not_owner', message: 'the socket peer does not belong to the reported pane process' }
      const thread = ctx.config.thread(h.thread_id)
      if (
        !thread ||
        entry.runtime === 'sdk' ||
        configuredRuntime(ctx.config.config, thread, ctx.config.sdkDefault) === 'sdk'
      )
        return { code: 'not_owner', message: 'SDK permission requests must come from the supervisor' }
    } else if (!byParents && (peerPid === undefined || (peerPid !== h.pid && this.pgid(peerPid) !== entry.pane_pid))) {
      return { code: 'not_owner', message: 'the socket peer is outside the recorded pane group' }
    }
    // one worker per thread: a second start connects only after the first one's socket closed
    if (kind === 'hello' && this.connectedThreads().includes(h.thread_id))
      return { code: 'worker_unavailable', message: `thread ${h.thread_id} already has a connected session` }
    return null
  }

  /**
   * Codex starts each tool server in a process group of its own, so its group never is the agent's. In its place, and only for a thread
   * whose RECORDED agent is not Claude: the kernel names the caller itself as the process at the other end, the recorded agent process is
   * alive and proven (its parent, group, start time and state: a dead or reused pid is not), and the caller's parents lead to it.
   */
  private agentToolServer(
    h: { thread_id: string; pid: number },
    peerPid: number | undefined,
    agentPid: number,
  ): boolean {
    if (peerPid === undefined || peerPid !== h.pid) return false
    const { entry, raw } = hostedSdkWorker(this.ctx.paths.home, h.thread_id, this.ctx.clock.now())
    if (entry?.pane_pid !== agentPid) return false
    const agent = raw?.sdk_agent
    return typeof agent === 'string' && agent !== '' && agent !== 'claude' && peerInProcessTree(peerPid, agentPid)
  }

  /** The SDK child of a thread whose runtime is `sdk` now, proven by its real parent, process group, start time and state; else undefined. */
  private hostedEntry(id: string) {
    const { ctx } = this
    const thread = ctx.config.thread(id)
    if (!thread || configuredRuntime(ctx.config.config, thread, ctx.config.sdkDefault) !== 'sdk') return undefined
    return hostedSdkWorker(ctx.paths.home, id, ctx.clock.now()).entry
  }

  /** Validates a worker's frame (schema, size, thread) and sends it as the live bridge's own. */
  async onOut(
    thread: string,
    raw: Record<string, unknown>,
  ): Promise<{ ok: true; state: 'sent' | 'queued' } | { ok: false; code: string; message: string }> {
    const { ctx } = this
    if (!HUB_OUT_TYPES.has(String(raw.type))) return { ok: false, code: 'bad_frame', message: 'frame type not allowed' }
    if (frameBytes(raw) > MAX_FRAME_BYTES) return { ok: false, code: 'too_large', message: 'frame too large' }
    const p = parseFrame(raw, { direction: 'bridge_to_relay' })
    if (!p.ok) return { ok: false, code: 'bad_frame', message: p.message }
    const f = p.frame
    const why = workerFrameProblem(f, thread, this.fenceDeps())
    if (why) return { ok: false, ...why }
    if (f.type === 'card.create') ctx.expiry?.sync()
    // A worker's final word on a card: the hub outlives the worker, so it settles the claim here, before the send waits for the
    // relay. A worker that dies between this and recording the result must not have its finished card failed by the sweep.
    const finalCard = f.type === 'card.update' && (f.state === 'done' || f.state === 'failed')
    const settledHere = finalCard && !this.o.store.isSettled(f.card_id) ? f.card_id : null
    if (finalCard) this.o.store.settleClaims([f.card_id], ctx.clock.now())
    if (!DURABLE.has(f.type)) {
      const sent = ctx.transport.sendEphemeral(f)
      // what the session last said about the thread: a `working` it never took back is cleared when its session is gone (working-row.ts)
      if (sent && f.type === 'status') workerStatusSent(ctx, f.thread_id, f.state)
      // never replayed: with no app connection it went nowhere, and the worker must not be told it did
      if (!sent) return { ok: false, code: 'not_sent', message: 'the app connection is down; the update was not sent' }
      return { ok: true, state: 'sent' }
    }
    // a dedicated thread's agent reply goes out with `push: false` while the relay takes turn pushes (unless the
    // owner has the thread on for everything): its turn pushes once, at its end
    // (router/turn-push.ts). What the turn owes is written now, before the send: a slow ack must not put the reply after the turn's end.
    // nothing of its live text follows it (#1720); a voice follow-up may arrive while the next reply is being written
    if (f.type === 'reply' && !isSpokenFollowUp(f.message)) ctx.session?.noteReplySent(f.message.thread_id)
    const owed = f.type === 'reply' ? ctx.turnPush?.take(thread, f.message, f.silent === true) : undefined
    const out: Frame = f.type === 'reply' ? { ...f } : f
    if (out.type === 'reply') {
      delete out.push // The hub sets this marker once the turn owes a push.
      if (owed?.mark === true) out.push = false
    }
    // the session replaced a card and closes it too, but it may end first, or be slower than the owner's next tap on the old one
    const replaces = out.type === 'card.create' ? replacedInLedger(ctx, out.card) : undefined
    const closes = out.type === 'card.update' && out.state === 'superseded' ? out.card_id : undefined
    if (closes !== undefined && supersededTold(ctx, closes)) return { ok: true, state: 'sent' } // the app has heard it from here
    try {
      const sent =
        out.type === 'card.create'
          ? sendCard(ctx, out, replaces)
          : ctx.transport.sendDurable(out, undefined, out.type === 'reply' ? REPLY_QUEUED_AFTER_MS : undefined)
      if (closes !== undefined && ctx.store.outboxGet(out.id)) noteSupersededTold(ctx, closes)
      const r = await this.sentOrQueued(out, sent)
      if (out.type === 'card.create' && replaces !== undefined) closeReplaced(ctx, out.card.id, replaces)
      // the worker's own confirm needs the ack back, which can be lost after the card went out: the hub confirms what it took
      if (out.type === 'card.create') this.o.store.confirmCardRaiser(out.card.id, ctx.clock.now())
      owed?.accepted()
      return { ok: true, state: r.state === 'acked' ? 'sent' : 'queued' }
    } catch (e) {
      owed?.undo()
      if (out.type === 'card.create' && e instanceof RelayRejectedError) refuseCardLater(ctx, out.card.id)
      // nothing was queued, so no result will reach the app: the claim must stay recoverable if the worker now stops
      if (settledHere !== null && e instanceof OutboxEnqueueError) this.o.store.unsettleClaims([settledHere])
      const code = (e as { code?: string }).code ?? 'internal'
      return { ok: false, code: String(code).slice(0, 40), message: (e as Error).message }
    }
  }

  /**
   * The send's result, or `queued` once the relay has not answered for QUEUED_ANSWER_MS and the outbox holds the frame: the session stops
   * listening after OUT_TIMEOUT_MS and would call it lost (#2155). The send goes on; a refusal after this reaches the agent and the
   * owner as for every queued frame (outbox-drop.ts).
   */
  private async sentOrQueued(frame: Frame, sent: Promise<DurableResult>): Promise<DurableResult> {
    const { clock, log, store } = this.ctx
    let timer: unknown
    const late = new Promise<'late'>((resolve) => {
      timer = clock.setTimeout(() => resolve('late'), QUEUED_ANSWER_MS)
    })
    try {
      const r = await Promise.race([sent, late])
      if (r !== 'late') return r
    } finally {
      clock.clearTimeout(timer)
    }
    if (!store.outboxGet(frame.id)) return sent // never called queued when nothing holds it
    sent.catch((e) => log.warn('hub: a queued send failed', { type: frame.type, error: (e as Error).message }))
    return { state: 'queued' }
  }

  private fenceDeps(): FenceDeps {
    const { ctx } = this
    return {
      config: ctx.config.config,
      cardRaiser: (id) => this.o.store.cardRaiser(id),
      ledgerThread: (id) => ctx.ledger.get(id)?.thread_id,
      messageThread: (id) =>
        (ctx.store.db.query('SELECT thread_id FROM messages WHERE id = ?').get(id) as { thread_id: string } | null)
          ?.thread_id,
    }
  }
}
