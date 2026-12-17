// Assembles the bridge: live (socket + inbound pipeline + timers) or headless (signed HTTP only).

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AGENTS_FEATURE, drivingActive, neutralizeControlTags, supervisorFresh } from '@talos-app/protocol'
import { defaultKeychainRunner, ServerSecrets } from './apps/keychain.ts'
import { AppService } from './apps/service.ts'
import { pruneAttachmentRetries } from './attachment-retry.ts'
import { attestHandler } from './attest.ts'
import { backfillCardRows, tellOwnerHistoryKeptAside } from './bridge-housekeeping.ts'
import type { BridgeOptions } from './bridge-options.ts'
import { createBrowserService } from './browser/wiring.ts'
import { bugContextFor } from './bug-context/service.ts'
import { CardExpiry } from './card-expiry.ts'
import { CardLedger } from './cards-ledger.ts'
import { BridgeTransport, type CallOptions, proofFromEnv } from './cli-link.ts'
import { type Clock, realClock } from './clock.ts'
import { assertSecureRelayUrl, type BridgePaths, paths as pathsOf } from './config.ts'
import { ConfigFile, supervisorFlagOpts } from './config-file.ts'
import {
  type BridgeContext,
  defaultThreadRef,
  postSystemNotice,
  reportUnansweredFromEarlierRuns,
  SeenTracker,
} from './context.ts'
import { DeviceStore } from './devices.ts'
import { Enrollment } from './enrollment.ts'
import { filesSentFor } from './files/sent.ts'
import { installFiles } from './files/wiring.ts'
import { FolderService, folderDeps } from './folders/service.ts'
import * as frames from './frames-out.ts'
import { quietWatchEach, quietWatchFile } from './fs-watch.ts'
import { ensureDir, mtimeMs } from './fsutil.ts'
import { bridgeFeatures } from './handshake.ts'
import { HealthMonitor } from './health/monitor.ts'
import { openHistoryOrKeepAside } from './history-recover.ts'
import { openHistory } from './history-store.ts'
import { HubClient } from './hub/client.ts'
import { HubServer } from './hub/server.ts'
import { Inbound } from './inbound.ts'
import { INSTRUCTIONS as INSTRUCTIONS_TEXT } from './instructions.ts'
import { keylessMedia } from './keyless-media.ts'
import { commitRotation, type KeyMaterial, loadBridgeKey, loadKeyFile } from './keys.ts'
import { agentDirFromEnv } from './last-good.ts'
import { startLocalOnly } from './local-only.ts'
import { createLogger, type Logger } from './log.ts'
import { startMainCards } from './main-cards-wiring.ts'
import { deliverMain, mainEmitter, replayMainInbound } from './main-inbound.ts'
import { bugReportWake, inboxRef, makeMainWake, retryMainWake } from './main-wake/wiring.ts'
import { sdkMainState, withSdkMainTurn } from './main-wake.ts'
import { mcpAddedFor } from './mcp-added/service.ts'
import { raiseMcpSignInCards } from './mcp-signin-cards.ts'
import { MediaStore } from './media.ts'
import { MediaRetention } from './media-retention.ts'
import { installMemory } from './memory/install.ts'
import { memoryRootsFor } from './memory/roots.ts'
import { fileKeyStore, ModLink } from './mod/link.ts'
import { type Notification, systemNotification, withDrivingMeta } from './notify.ts'
import { nyxHook } from './nyx-signin.ts'
import { tellAgentOfDrop } from './outbox-drop.ts'
import { withPaneRun } from './pane-run.ts'
import { notePeers } from './peer/service.ts'
import { PermissionRelay, type VerdictSender } from './permission/relay.ts'
import { defaultApprovingPlugins } from './plugins/agent-plugins.ts'
import { ProblemService } from './problems/service.ts'
import { noteRelay } from './relay/auto.ts'
import { type ReadyFrame, RelayClient } from './relay-client.ts'
import { relayFeaturesMemo } from './relay-features-memo.ts'
import { RelayHttp } from './relay-http.ts'
import { RelaySilence } from './relay-silence.ts'
import { governorState } from './router/governor.ts'
import { ThreadRouter } from './router/router.ts'
import { UsagePool } from './router/usage-pool.ts'
import { ScheduleService } from './schedules/service.ts'
import { threadTraceService } from './sdk-thread/trace-service.ts'
import { createSearchService, type SearchServiceHandle } from './search/install.ts'
import { SessionControls } from './session/controls.ts'
import { mcpServersTick } from './session/main-mcp-servers-tick.ts'
import { StatusWriter, statusStartFacts } from './status-file.ts'
import { PendingResults, within } from './stopping.ts'
import { createPaneIO, createTermService } from './term/wiring.ts'
import { callTool, toolsFor } from './tools/index.ts'
import { workerStoreOf } from './tools/read-inbound.ts'
import { HttpTransport, LiveTransport } from './transport.ts'
import { Tripwire } from './tripwire.ts'
import { noteFenceFlip, noteLockFlip, noteOutsideText, noteTrustFlip } from './trust.ts'
import { pruneTtsFiles } from './tts.ts'
import { wireUndo } from './undo/wire.ts'
import { BRIDGE_CLIENT_NAME, BRIDGE_COMMIT, BRIDGE_VERSION } from './version.ts'
import { installVoice } from './voice/install.ts'
import { WorkersReader } from './worker/files.ts'
import { adoptLegacyInboxes, keptInboxThreadIds, pruneInboxes, removeGoneInboxes } from './worker/inbox.ts'
import { WorkerStore } from './worker/store.ts'
import { WorkerTransport } from './worker/transport.ts'

export {
  agentInstructions,
  RUN_INSTRUCTION,
  RUN_ONLY_WORDS,
  TRUST_INSTRUCTIONS,
  WORKER_INSTRUCTIONS,
} from './instructions.ts'

export type { BridgeOptions }
// scripts/size-budget.test.ts looks for this exact line; the text itself lives in instructions.ts.
export const INSTRUCTIONS = INSTRUCTIONS_TEXT

const PRUNE_EVERY_MS = 6 * 3600_000
/**
 * How long stop() waits for hand-overs already under way to finish their books before it closes the store. A hand-over still
 * unresolved after this (an agent channel that answers slowly) is not lost: its seen and consumed writes are skipped cleanly
 * once the store is closed (inbound.ts), so the relay's replay gives it to the next bridge: a duplicate at worst, never a loss.
 */
const INBOUND_SETTLE_CAP_MS = 1000
/** How long stop() waits for a `read_inbound` response that is still being written (under lifecycle.ts's 4 s force-exit). */
const RESULT_WRITE_CAP_MS = 1000

export const POLL_MS = 10_000
export const RELAY_RESTART_NOTICE =
  'Tool prompts as cards turns on after you restart the session. Choose Restart session in the Talos menu bar, or quit and restart Claude Code in your terminal.'

/**
 * Every notification the agent gets: outside text in a thread cancels the owner's earlier ask there (trust.ts ownerAskedIn),
 * and driving mode (docs/V2-FEATURES.md V4.1.4) stamps owner-trust notes so they say the owner is listening.
 */
const toAgent =
  (
    d: Parameters<typeof noteOutsideText>[0],
    config: { readonly config: Parameters<typeof drivingActive>[0] },
    send: (n: Notification) => Promise<void>,
  ) =>
  (n: Notification): Promise<void> => {
    noteOutsideText(d, n)
    return send(withDrivingMeta(n, drivingActive(config.config, d.clock.now())))
  }

/**
 * The status.json fields the update queues read: the governor (the Linux restart-on-update queue holds unless it is ok, off or unknown) and
 * the owner's newest message time (the Mac app's updater postpones on a change). See status-file.ts.
 */
function queueSignals(ctx: BridgeContext): {
  governor: ReturnType<typeof governorState>
  last_owner_at: string | null
} {
  return { governor: governorState(ctx), last_owner_at: ctx.store.kvGet('last_owner_ts') ?? null }
}

/** A thread session's proof for the bridge, when this process runs inside one. */
const proofOpts = (env: { workerThread?: string; workerNonce?: string }): CallOptions => {
  const proof = proofFromEnv(env)
  return proof ? { proof } : {}
}

export class Bridge {
  readonly ctx: BridgeContext
  readonly paths: BridgePaths
  readonly inbound: Inbound | undefined
  readonly enrollment: Enrollment
  readonly expiry: CardExpiry
  readonly client: RelayClient | undefined
  private keyRef: KeyMaterial | undefined
  private keyMtime = 0
  private keyLabels: string[] = []
  private pollTimer: unknown = null
  private lastPrune = 0
  private watchers: Array<{ close(): void }> = []
  private readonly pollMs: number
  private stopMemory: () => void = () => {}
  private tripwire?: Tripwire
  private debounce: unknown = null
  /** Test seam: how many file-watch events each watched folder has delivered. Throws on a bridge with the home watch off (it can never see one). */
  private readonly hits: Record<string, number> = {}
  get watchHits(): Record<string, number> {
    if (this.after.homeWatch === false) throw new Error('the home watch is off (homeWatch: false)')
    return this.hits
  }
  private health: HealthMonitor | undefined
  /** The owner's attachment retention (media-retention.ts): the live main bridge only. */
  private mediaRetention: MediaRetention | undefined
  /** O6: posts to ntfy after 10 awake minutes without the relay; inert without TALOS_APP_ALERT_NTFY_URL. */
  private silence: RelaySilence | undefined
  /** D47: status.json for the menu bar. Live bridge only; a worker or headless process never has one. */
  private statusWriter: StatusWriter | undefined
  private emitFn?: ReturnType<typeof mainEmitter>
  /** The relay's last `ready` listed `agents/1` (docs/SUBAGENTS.md): an older relay answers `session.agents` bad_frame. */
  private relayAgents = false
  /** The readings in the last main state sent to the app (so a poll sends it again only when they change). */
  private usageSentKey = ''
  /** The last `ready.features` from the relay: what it reads decides what `session.state` may carry (frames-out.ts sessionStateFrame). */
  private relayFeatureNames: readonly string[] = []
  private stopped = false
  private closed = false
  /** Another bridge took over this key (4409) and this one has not rejoined (`pauseSuperseded`, `rejoin`). */
  private superseded = false
  /** D39: the unanswered-message report ran for this process (`ready` repeats on every reconnect). */
  private configRecovered = false
  private undoRecovered = false
  private slackSendRecovered = false
  private unansweredChecked = false
  private relayRestartTold = false
  private healthyStartNoted = false
  /** The two test seams and hooks the bridge reads after its constructor: the first healthy start, and a slow stop. */
  private readonly after: Pick<
    BridgeOptions,
    'onHealthyStart' | 'stopDelay' | 'peers' | 'slack' | 'keyless' | 'homeWatch'
  >
  private readonly results = new PendingResults()
  private historyKeptAsideTold = false
  private readonly clock: Clock
  private readonly log: Logger
  /** Option C, live bridge only: the routing table and the hub socket for thread sessions (docs/OPTION-C.md). */
  readonly router: ThreadRouter | undefined
  readonly hub: HubServer | undefined
  /** Option C, worker mode only: the connection to main's hub. */
  readonly hubClient: HubClient | undefined
  private constructor(opts: BridgeOptions, keyRef: KeyMaterial | undefined) {
    const { env } = opts
    // TALOS_APP_CHRONOS_NOW is a test hook (S1.4): a production bundle that sees it refuses to start, like the relay does
    if (env.chronosNow && env.nodeEnv !== 'test')
      throw new Error(
        'TALOS_APP_CHRONOS_NOW is a test-only setting; unset it (it makes the scheduler think it is another time)',
      )
    this.clock = opts.clock ?? realClock
    this.pollMs = opts.pollMs ?? POLL_MS
    this.paths = pathsOf(env.home, env.inboxRoot)
    const p = this.paths
    for (const d of [p.home, p.media, p.approved, p.enrollPending, p.onboardingDir]) ensureDir(d)
    this.log = opts.logger ?? createLogger(p.home, env.logLevel)
    this.keyRef = keyRef
    this.after = opts
    this.keyMtime = mtimeMs(p.bridgeKey)
    const live = !opts.headless && env.live
    const instance = opts.instance ?? `bi_${randomBytes(6).toString('hex')}`
    // Option C worker mode (docs/OPTION-C.md): never live; server.ts refuses TALOS_APP_BRIDGE=1 before we get here
    const worker = env.workerThread
    if (worker && live) throw new Error('a thread session (TALOS_APP_WORKER_THREAD) never runs as the live bridge')
    const getKey = () => {
      if (opts.keyless)
        throw new Error('Sending files and reading attachments go through Talos. Ask the agent in a thread to do it.')
      if (!this.keyRef) throw new Error(`no bridge key at ${p.bridgeKey}; run: talos-app init --relay-url <url>`)
      return this.keyRef
    }
    const http = new RelayHttp(env.relayUrl ?? '', getKey, opts.fetchFn, undefined, (m, f) => this.log.warn(m, f))
    const macWorkers = new WorkersReader(p.home)
    // what the Mac's supervisor says it can do, while its heartbeat is fresh (workers.json)
    const config = new ConfigFile(p.configJson, {
      log: this.log,
      ...supervisorFlagOpts((key) => {
        const f = macWorkers.read()
        return supervisorFresh(f, this.clock.now()) && f?.supervisor[key] === true
      }),
    })
    config.load()
    // only the live main bridge may move a damaged history aside; any other process leaves the file to it
    const store =
      live && !worker ? openHistoryOrKeepAside(p.historyDb, this.log, this.clock.now()).store : openHistory(p.historyDb)
    const devices = new DeviceStore(p.devicesJson)
    let transport: LiveTransport | HttpTransport | WorkerTransport | BridgeTransport
    let client: RelayClient | undefined
    let hubClient: HubClient | undefined
    if (worker) {
      hubClient = new HubClient({
        sockPath: p.hubSock,
        legacySockPath: p.hubSockLegacy,
        threadId: worker,
        nonce: env.workerNonce ?? '',
        log: this.log,
      })
      const ws = new WorkerStore(store.db)
      transport = new WorkerTransport(worker, hubClient, ws, this.log, () => this.clock.now())
    } else if (live) {
      // the socket's events call back into this object, which does not exist yet: they only run after start()
      const wire = {
        get connected() {
          return client?.connected ?? false
        },
        send: (f: Record<string, unknown>) => client?.send(f) ?? false,
      }
      transport = new LiveTransport(wire, store, http, this.clock, this.log, (row) => tellAgentOfDrop(this.ctx, row))
    } else {
      transport = opts.keyless ? new BridgeTransport(p.hubSock, proofOpts(env)) : new HttpTransport(http)
    }

    // every session's plan-usage reading; main's state goes to the app with the newest per kind (router/usage-pool.ts)
    const usage = live ? new UsagePool(this.log) : undefined
    const modLink = new ModLink({
      clock: this.clock,
      approvingPlugins: defaultApprovingPlugins(),
      log: this.log,
      // Only a live bridge owns the key file; a headless process must not rotate the running bridge's secret.
      ...(live ? { keys: fileKeyStore(p.modKey) } : {}),
      sink: {
        state: (state) => {
          if (!live) return
          const now = this.clock.now()
          // an offline state (the mod lapsed) goes as it is: no readings, just who and when
          const sdk = env.mainSdk ? sdkMainState(p.home, now)?.state : undefined
          const main = withSdkMainTurn(modLink.liveState(), sdk)
          const out = usage && main ? usage.forApp(main, now) : state
          this.usageSentKey = JSON.stringify(out.rate_limits)
          transport.sendEphemeral(frames.sessionStateFrame(now, out, this.relayFeatureNames))
        },
        inventory: (inventory) => {
          if (live) transport.sendEphemeral(frames.sessionInventoryFrame(this.clock.now(), inventory))
        },
        agents: (agents) => {
          if (live && this.relayAgents) transport.sendEphemeral(frames.sessionAgentsFrame(this.clock.now(), agents))
        },
        result: (r) => this.ctx.session.onModResult(r),
      },
    })
    this.ctx = {
      independentOfMain: live && !worker && opts.independentOfMain === true,
      mode: live ? 'live' : 'headless',
      env,
      paths: p,
      log: this.log,
      clock: this.clock,
      config,
      devices,
      store,
      ledger: new CardLedger(store),
      media: keylessMedia(
        new MediaStore(p, http, this.log),
        opts.keyless === true,
        p.hubSock,
        proofOpts(env),
        hubClient,
      ),
      http,
      transport,
      seen: new SeenTracker(live && !worker ? { store, clock: this.clock } : undefined),
      mod: modLink,
      ...(usage ? { usage } : {}),
      emit: toAgent({ store, clock: this.clock }, config, (n) => this.deliver(n)),
      permission: undefined as unknown as PermissionRelay,
      session: undefined as unknown as SessionControls,
      ...(worker ? { worker: { thread: worker, ...(hubClient ? { hub: hubClient } : {}) } } : {}),
    }
    this.hubClient = hubClient
    if (live) {
      // every main-session notification passes the routing table first; a dedicated thread's owner message may go to its session
      const router = new ThreadRouter(this.ctx, (n) => this.deliver(n), {
        store: workerStoreOf(this.ctx),
        onCardUndelivered: (id, told) => this.inbound?.cardNotDelivered(id, told),
        workerFeatures: (thread) => this.hub?.featuresOf(thread),
      })
      this.router = router
      this.ctx.leads = {
        unreachable: (thread) => router.leadUnreachable(thread),
        deliver: () => router.deliverHandoffs(),
      }
      this.ctx.emit = toAgent({ store, clock: this.clock }, config, (n) => router.route(n))
      wireUndo(this.ctx, opts.undo)
      this.hub = new HubServer(this.ctx, {
        store: router.store,
        keyInfo: () => (this.keyRef ? { publicKeyB64: this.keyRef.publicKeyB64, keyId: this.keyRef.keyId } : undefined),
      })
    }
    // search (docs/V2-FEATURES.md V3): the FTS5 probe decides whether `search/1` is advertised; only the live bridge reconciles
    this.ctx.search = createSearchService(store, { live, log: this.log, mediaDir: p.media })
    // the Files sheet's list (src/files/sent.ts): the files sent in Talos, from the same history
    this.ctx.filesSent = filesSentFor(this.ctx, store)
    this.ctx.schedules = new ScheduleService(this.ctx, {
      connected: () => client?.connected ?? false,
      instance,
      watch: opts.scheduleWatch ?? true,
      ...(opts.scheduleWatchFn ? { watchFn: opts.scheduleWatchFn } : {}),
      ...(opts.chronosNow
        ? { chronosNow: opts.chronosNow }
        : env.chronosNow
          ? { chronosNow: () => env.chronosNow }
          : {}),
      ...(opts.discoveryTimeoutMs ? { discoveryTimeoutMs: opts.discoveryTimeoutMs } : {}),
      ...(opts.wrapSchedulerAdapter ? { wrapAdapter: opts.wrapSchedulerAdapter } : {}),
      ...(opts.heartbeat ? { heartbeat: opts.heartbeat } : {}),
    })
    if (live) {
      // WP-V1: the health beat (docs/V2-FEATURES.md V2.2); advertised as health/1 once it exists
      this.health = new HealthMonitor(this.ctx, { connected: () => client?.connected ?? false })
      this.ctx.health = this.health
      if (!worker) this.mediaRetention = new MediaRetention(this.ctx, p.media)
    }
    this.ctx.permission = new PermissionRelay(this.ctx)
    // O1: only a live main-session bridge can mint a settings card (a worker or a headless process has no relay socket to ask)
    if (live && !worker) startMainCards(this.ctx, this.after.peers, this.after.slack)
    this.ctx.session = new SessionControls(this.ctx)
    // MCP apps: only a live bridge answers app requests; the service does nothing until TALOS_APP_APPS=1
    if (live) {
      // a Keychain write that does not hold is an `error` line, which files a problem report
      const keychain = defaultKeychainRunner(env.home, undefined, undefined, {
        onProblem: (m, f) => this.ctx.log.error(m, f),
      })
      this.ctx.apps = new AppService(this.ctx, { secrets: new ServerSecrets(keychain), ...(opts.apps ?? {}) })
    }
    // The remote terminal's read-only view of the agent's pane: the live main bridge, with tmux on this Mac (src/term)
    if (worker) this.ctx.panes = createPaneIO(p.home, opts.term)
    if (live && !worker) this.ctx.term = createTermService(this.ctx, p.home, opts.term)
    // The one browser the owner watches and the agent uses (src/browser)
    if (live && !worker) this.ctx.browser = createBrowserService(this.ctx, env, opts.browser)
    // WP-V5: the memory browser (only a live bridge answers the app; headless processes would just hold a second index)
    if (live) this.stopMemory = installMemory(this.ctx)
    if (live && !worker) this.ctx.memoryRoots = memoryRootsFor(this.ctx, opts.undo?.agentDir) // Settings > Memory folders
    if (live && !worker) this.ctx.mcpAdded = mcpAddedFor(this.ctx, opts.mcpAdded) // "Add a tool" (src/mcp-added/)
    // the play button on agent messages: reads a stored message aloud with the owner's own TTS command
    if (live) installVoice(this.ctx, Boolean(worker), opts)
    if (live && !worker) this.ctx.threadTrace = threadTraceService(p.home, () => this.clock.now(), this.ctx.env.mainSdk) // Behind the curtain
    // the folder picker: folder names under home for the owner's signed device (never in a thread session's process)
    if (live && !worker) this.ctx.folders = new FolderService(folderDeps(env.home, process.env, opts.folders))
    // the Files pane, the AGENTS.md editor and uploads, for the owner's signed device (never in a thread session's process)
    if (live && !worker) installFiles(this.ctx, { talosHome: env.home, now: () => this.clock.now() }, opts)
    // the bug reporter's read: versions, filed errors and the cleaned log tail, for the owner's signed device only
    if (live && !worker) this.ctx.bugContext = bugContextFor(p, () => this.claudeCodeVersion())
    // Wakes Main on the bridge's own account (a bug report, a failed job): written down first, so a restart keeps them
    if (live && !worker) this.ctx.mainWake = makeMainWake(this.ctx, store.db, this.clock, this.log)
    // Problem reports: the live main bridge files them, and sees its own `error` log lines (never a worker or a headless run)
    if (live && !worker) {
      this.ctx.problems = new ProblemService({
        home: p.home,
        clock: this.clock,
        log: this.log,
        timezone: () => config.config.timezone,
        bridgeVersion: BRIDGE_VERSION,
        userHome: homedir(),
        notice: (text) => postSystemNotice(this.ctx, text, { thread: inboxRef(this.ctx) }),
        fetchScreenshot: (ref) => this.ctx.media.download(ref),
        wake: bugReportWake(this.ctx, this.clock),
      })
      this.log.setErrorTap?.(this.ctx.problems.tap)
      // security files changed outside the app: one line in the Inbox thread (no agent wake-up)
      this.tripwire = new Tripwire({
        home: p.home,
        now: () => this.clock.now(),
        clock: this.clock,
        alert: (text) => postSystemNotice(this.ctx, text, { thread: inboxRef(this.ctx) }),
      })
    }
    this.enrollment = new Enrollment(this.ctx, () => opts.undo?.agentDir ?? agentDirFromEnv(process.env))
    this.expiry = new CardExpiry(this.ctx)
    if (live) {
      this.ctx.expiry = this.expiry
      this.inbound = new Inbound(this.ctx, this.enrollment, this.expiry, opts.inbound)
      client = new RelayClient({
        relayUrl: env.relayUrl as string,
        loadKeys: () => this.loadKeyCandidates(),
        client: { name: BRIDGE_CLIENT_NAME, version: BRIDGE_VERSION.slice(0, 40) },
        // read at each hello: search/memory/health appear once their services are installed (docs/V2-FEATURES.md V1)
        features: () => bridgeFeatures(withPaneRun(this.ctx, () => void this.client?.restartNow({ keepKey: true }))),
        agentConfigRev: () => this.ctx.config.config.rev,
        clock: this.clock,
        log: this.log,
        ...(opts.random ? { random: opts.random } : {}),
        onKeyFallback: (i) => this.onKeyFallback(i),
        // the relay's last ready.features, so a restart's first hello is already the whole list (relay-features-memo.ts)
        featuresMemo: relayFeaturesMemo(this.paths.relayFeatures, env.relayUrl as string, this.log),
        events: {
          onReady: (ready) => this.onReady(ready),
          onFrame: (raw, frame) => {
            if (frame.type === 'ack') (this.ctx.transport as LiveTransport).onAck(frame.ref, frame.seq)
            else this.inbound?.onFrame(raw, frame)
          },
          onBadFrame: (raw, message) => this.inbound?.onBadFrame(raw, message),
          onDisconnect: ({ code, authed }) => {
            this.log.info('relay socket closed', { code, authed })
            this.ctx.term?.endAll('mac_offline', false) // the relay dropped its side of every view with the socket
            this.ctx.browser?.endAll('ended', false)
            this.ctx.dialogs?.relayGone()
            this.statusWriter?.poke()
          },
          onSuperseded: () => this.pauseSuperseded(),
        },
      })
      this.client = client
      this.silence = new RelaySilence({
        url: env.alertNtfyUrl,
        connected: () => client?.connected ?? false,
        clock: this.clock,
        log: this.log,
        ...(opts.relaySilence ?? {}),
      })
      this.statusWriter = new StatusWriter({
        path: p.status,
        clock: this.clock,
        log: this.log,
        instance,
        commit: BRIDGE_COMMIT,
        ...statusStartFacts(env, this.log),
        snapshot: () => ({
          mode: 'live',
          relay: {
            connected: client?.connected ?? false,
            last_connect_at: this.ctx.store.kvGet('last_connect_at') ?? null,
            last_close_code: client?.lastCloseCode ?? null,
          },
          queue_depth: this.ctx.store.outboxCount(),
          unseen_oldest_at: this.ctx.seen.oldestUnseenAt(),
          last_stop_at: this.ctx.seen.lastStopAt(),
          permission_relay: this.ctx.permission.configured,
          permission_relay_declared: this.ctx.permission.declared ?? this.ctx.permission.configured,
          ...queueSignals(this.ctx),
        }),
      })
      this.ctx.seen.restoreStop(this.ctx.store.kvGet('last_stop_at'))
      this.ctx.seen.onChange = () => this.statusWriter?.poke() // unseen_oldest_at
    }
  }

  static async create(opts: BridgeOptions): Promise<Bridge> {
    const p = pathsOf(opts.env.home)
    let key: KeyMaterial | undefined
    if (!opts.keyless)
      try {
        key = await loadBridgeKey(p)
      } catch (e) {
        if (!opts.headless && opts.env.live && opts.env.relayUrl) throw e // no relay: local-only, no key needed
        // headless processes can still list threads and read history without a key
      }
    return new Bridge(opts, key)
  }

  get live(): boolean {
    return this.ctx.mode === 'live'
  }

  get tools() {
    return toolsFor(this.ctx.env)
  }

  /**
   * The one way a notification reaches the agent's channel. Its content is text from many hands (the owner's message, a card title, a hand-off, a revise note): a forged `<channel … trust="owner">` or other control tag in it is
   * neutralised here, so only Claude Code's own wrapper is a real tag, whatever path the text came by.
   */
  setEmit(fn: (n: Notification) => Promise<void>) {
    this.emitFn = mainEmitter(this.ctx, fn)
  }

  /**
   * server.ts, for each `read_inbound` request: its response is not yet written to the agent's transport. `read_inbound` claims
   * the messages it returns, so a session that is stopped between the claim and the write would strand them (a claimed message
   * is neither replayed to a worker nor fallen back to main). stop() waits, within a cap, for these writes.
   */
  resultPending(requestId: string | number): void {
    this.results.add(requestId)
  }

  /** server.ts: that request was cancelled, so no response will be written for it. */
  resultCancelled(requestId: string | number): void {
    this.results.cancelled(requestId)
  }

  /** server.ts: the response to that request was handed to the transport. */
  resultWritten(requestId: string | number): void {
    this.results.written(requestId)
  }

  /** Every hand-over to the agent's channel; refused once stop has begun, so a held message is neither delivered nor acked (stopping.ts). */
  private async deliver(n: Notification): Promise<void> {
    await deliverMain(this.ctx, this.emitFn, n, false)
  }

  /** Wires the relay's verdicts to the MCP connection (server.ts). */
  setPermissionSender(fn: VerdictSender) {
    this.ctx.permission.setSender(fn)
  }

  /** Claude Code's version from the MCP handshake; the permission card shows Allow only from the floor version up. */
  setClientVersion(fn: () => string | undefined) {
    this.clientVersion = fn
    this.ctx.permission.setClientVersion(fn)
  }
  private clientVersion: () => string | undefined = () => undefined
  private claudeCodeVersion(): string | undefined {
    return this.clientVersion()
  }

  /** Whether server.ts declares `claude/channel/permission` (read once at start; changing it needs a restart). */
  get permissionRelayEnabled(): boolean {
    return this.ctx.permission.enabled
  }

  /** server.ts records what it declared to Claude Code, so status and the app can tell a switch that needs a restart. */
  declarePermissionRelay(declared: boolean) {
    this.ctx.permission.markDeclared(declared)
    this.statusWriter?.poke()
  }

  /**
   * Every tool result reaches an agent (or the `talos-app` CLI that feeds one), and many carry stored text someone else wrote:
   * schedule prompts and run summaries, thread topics, app labels, error messages. A control tag in any of them is neutralised
   * here, once, like the channel notifications in setEmit.
   */
  async callTool(name: string, args: Record<string, unknown>) {
    const r = await callTool(this.ctx, name, args)
    return {
      ...r,
      content: r.content.map((c) => (c.type === 'text' ? { ...c, text: neutralizeControlTags(c.text) } : c)),
    }
  }

  // ---- live ------------------------------------------------------------------------------------------------------

  start() {
    if (!this.client) return
    if (!this.ctx.env.relayUrl)
      return startLocalOnly(this.statusWriter, this.hub, this.router, this.log, this.ctx, this.watchers, this.inbound)
    assertSecureRelayUrl(this.ctx.env.relayUrl)
    this.client.onNyxCallback ??= nyxHook(this.ctx, this.client) // Memory > Nyx: nyx-read/1 is listed once memory.nyx_url is saved
    this.client.onAttest ??= attestHandler(() => this.keyRef, this.ctx.env.relayUrl, this.paths, this.clock)
    this.prune()
    backfillCardRows(this.ctx)
    this.ctx.permission.sweepStale()
    this.inbound?.sweepInterrupted() // before the socket: a replayed tap must find its marker already settled
    this.ctx.config.markSynced({ ...this.ctx.config.config, rev: -1 }) // force the first config.sync after ready
    void replayMainInbound(this.ctx, this.emitFn)
    this.client.start()
    this.statusWriter?.start()
    this.health?.start()
    this.silence?.start()
    this.ctx.problems?.start()
    this.tripwire?.start()
    this.ctx.peers?.start()
    // Option C: the hub socket for thread sessions, and the deadlines of messages routed before a restart
    this.hub?.start().catch((e) => this.log.warn('hub socket not started', { error: (e as Error).message }))
    this.router?.resume()
    this.expiry.sync()
    this.ctx.apps?.start()
    this.schedulePoll()
    const hit = (key: string) => {
      this.hits[key] = (this.hits[key] ?? 0) + 1
      this.pokePoll()
    }
    // the owner's y/N lands in enroll-pending/ (a non-recursive watch of home never sees it), so watch both
    if (this.after.homeWatch !== false)
      this.watchers.push(
        ...quietWatchEach([this.paths.home, this.paths.enrollPending, this.paths.onboardingDir], hit),
        // the folder watch misses an edit made in place and is late under load; the file itself is looked at every second
        quietWatchFile(this.paths.configJson, () => hit(this.paths.configJson)),
      )
  }
  private async loadKeyCandidates(): Promise<KeyMaterial[]> {
    if (this.after.keyless) return [] // a key-less process (a thread session, a command) never reads a key
    const out: KeyMaterial[] = []
    this.keyLabels = []
    if (this.keyRef) {
      out.push(this.keyRef)
      this.keyLabels.push('current')
    }
    for (const [label, path] of [
      ['prev', this.paths.bridgeKeyPrev],
      ['next', this.paths.bridgeKeyNext],
    ] as const) {
      try {
        const k = await loadKeyFile(path)
        if (k && !out.some((x) => x.keyId === k.keyId)) {
          out.push(k)
          this.keyLabels.push(label)
        }
      } catch {
        // an unreadable candidate is skipped
      }
    }
    return out
  }

  private onKeyFallback(i: number) {
    const label = this.keyLabels[i] ?? 'unknown'
    this.log.warn('rotation_incomplete', { connected_with: label })
    if (label === 'next') {
      try {
        commitRotation(this.paths)
      } catch (e) {
        this.log.error('could not finish the key rotation', { error: (e as Error).message })
      }
    }
  }

  private onReady(ready: ReadyFrame) {
    const { ctx } = this
    // a `ready` that lands after supersede/stop (headless transport, closed store) has nothing to flush
    if (ctx.mode !== 'live' || this.stopped || this.closed) return
    if (this.superseded) this.rejoin()
    ctx.store.kvSet('last_connect_at', new Date(this.clock.now()).toISOString())
    this.statusWriter?.poke()
    ctx.config.reloadIfChanged()
    // resend what the relay never acked first, so the fresh config.sync below is not sent twice
    ;(ctx.transport as LiveTransport).flushOutbox()
    this.syncConfig()
    this.noteTrust()
    this.expiry.sync()
    this.relayFeatureNames = ready?.features ?? []
    this.ctx.session.setRelayFeatures(ready?.features ?? [])
    this.router?.setRelayFeatures(ready?.features ?? [])
    ctx.usage?.setRelayFeatures(ready?.features ?? [])
    this.usageSentKey = '' // the relay may read `as_of` now (or no longer): main's state goes again at the next poll
    this.router?.resendStatus()
    this.inbound?.onReady(ready.features ?? [], ready.server_seq)
    // D39: once per process. `ready` fires on every reconnect, and a plain socket drop is not a session that died.
    if (!this.unansweredChecked) {
      this.unansweredChecked = true
      void reportUnansweredFromEarlierRuns(ctx)
    }
    // once per process, like the report above: a damaged history was kept aside at start, and the owner is told at the first ready
    if (!this.historyKeptAsideTold) {
      this.historyKeptAsideTold = true
      void tellOwnerHistoryKeptAside(ctx)
    }
    this.health?.onReady()
    ctx.schedules?.onReady(ready?.features ?? [])
    ctx.configProposals?.setRelayFeatures(ready?.features ?? [])
    ctx.slackBots?.onReady(ready?.features ?? [])
    ctx.dialogs?.setRelayFeatures(ready?.features ?? [])
    ctx.screenConsent?.setRelayFeatures(ready?.features ?? [])
    ctx.undoCards?.setRelayFeatures(ready?.features ?? [])
    ctx.undoMarks?.setRelayFeatures(ready?.features ?? [])
    if (!this.slackSendRecovered && ctx.slackReply) {
      this.slackSendRecovered = true // once per process, like the undo cards below
      void ctx.slackReply
        .recover()
        .catch((e) => this.log.warn('slack reply card recovery failed', { error: (e as Error).message }))
    }
    if (!this.undoRecovered && ctx.undoCards) {
      this.undoRecovered = true // once per process, like the settings cards below
      void ctx.undoCards
        .recover()
        .catch((e) => this.log.warn('undo card recovery failed', { error: (e as Error).message }))
    }
    if (!this.configRecovered && ctx.configProposals) {
      this.configRecovered = true // once per process, like the unanswered report
      void ctx.configProposals
        .recover()
        .catch((e) => this.log.warn('config card recovery failed', { error: (e as Error).message }))
      void ctx.screenConsent
        ?.recover()
        .catch((e) => this.log.warn('screen consent card recovery failed', { error: (e as Error).message }))
      void ctx.actionRuleAsks
        ?.recover()
        .catch((e) => this.log.warn('action rule card recovery failed', { error: (e as Error).message }))
    }
    // docs/SUBAGENTS.md 5.3: agents frames only to a relay that passes them on; a fresh one gets the held snapshot now
    this.relayAgents = (ready?.features ?? []).includes(AGENTS_FEATURE)
    if (this.relayAgents) ctx.mod.resendAgents()
    this.enrollment.poll().catch((e) => this.log.warn('enrollment poll failed', { error: (e as Error).message }))
    // last, so a start that throws anywhere above is not counted as one that went well
    if (!this.healthyStartNoted) {
      this.healthyStartNoted = true // `ready` repeats on every reconnect; a start is healthy once
      try {
        this.after.onHealthyStart?.()
      } catch (e) {
        this.log.warn('healthy start not recorded', { error: (e as Error).message })
      }
    }
  }

  private syncConfig() {
    const { ctx } = this
    if (!ctx.config.needsSync()) return
    const cfg = ctx.config.config
    ctx.transport
      .sendDurable(frames.configSyncFrame(this.clock.now(), cfg))
      .catch((e) => this.log.warn('config.sync not sent', { error: (e as Error).message }))
    ctx.config.markSynced(cfg)
  }

  private schedulePoll() {
    if (this.stopped) return
    this.pollTimer = this.clock.setTimeout(() => {
      void this.poll().finally(() => this.schedulePoll())
    }, this.pollMs)
  }

  /** Retention: old history rows, the log, and TTS audio and upload copies older than the history window. Cheap, so it runs at start and every few hours. */
  private prune() {
    this.lastPrune = this.clock.now()
    try {
      this.ctx.store.pruneSeen(this.lastPrune)
      pruneAttachmentRetries(this.ctx, this.lastPrune)
      this.router?.store.prune(this.lastPrune)
      // folders an earlier build made carry no marker: mark them once, and only in the default root (never a shared one)
      adoptLegacyInboxes(this.paths.inbox, join(this.ctx.env.userHome, '.talos-inbox'))
      pruneInboxes(this.paths.inbox, this.lastPrune)
      removeGoneInboxes(this.paths.inbox, keptInboxThreadIds(this.ctx.config.config))
      const n = this.ctx.store.pruneOld(this.lastPrune, { historyDays: this.ctx.env.historyDays })
      const files = pruneTtsFiles(
        this.paths.media,
        this.lastPrune,
        // 0 days means keep history forever, so the files behind it stay too
        this.ctx.env.historyDays > 0 ? this.ctx.env.historyDays * 24 * 3600_000 : Number.POSITIVE_INFINITY,
      )
      if (n.messages || n.cards || files) this.log.info('pruned', { ...n, tts_files: files })
    } catch (e) {
      this.log.warn('prune failed', { error: (e as Error).message })
    }
  }

  /** A trust mode flip is said out loud in the thread, whether it happened while the bridge ran or while it was down. */
  private noteTrust() {
    const notes = { trust: noteTrustFlip, lock: noteLockFlip, fence: noteFenceFlip, peer: notePeers, relay: noteRelay }
    for (const [what, note] of Object.entries(notes))
      void note(this.ctx).catch((e) => this.log.warn(`${what} note failed`, { error: (e as Error).message }))
  }

  private pokePoll() {
    if (this.debounce) this.clock.clearTimeout(this.debounce)
    this.debounce = this.clock.setTimeout(() => void this.poll(), 200)
  }

  /** Everything shared through files: config edits, key rotation, enrollment answers, cards from headless jobs. */
  async poll() {
    if (this.stopped) return
    if (this.clock.now() - this.lastPrune > PRUNE_EVERY_MS) this.prune()
    try {
      if (this.ctx.config.reloadIfChanged() && this.client?.connected) this.syncConfig()
      this.noteTrust()
      // its own try: a store error here must never skip the rest of the poll
      try {
        this.mediaRetention?.tick()
      } catch (e) {
        this.log.warn('media retention tick failed', { error: (e as Error).message })
      }
      this.ctx.permission.reconcile()
      // a fleet message a thread's own session queued (another process) is sent now, not at the outbox's next timer
      void this.ctx.peers?.drain()
      await replayMainInbound(this.ctx, this.emitFn)
      if (this.statusWriter) await this.ctx.seen.resendToMain(this.ctx, (n) => this.deliver(n))
      await retryMainWake(this.ctx, this.log) // a wake Main's channel refused is sent again
      this.tellRelayNeedsRestart()
      // A row the relay never acked stays queued; on a link that stayed up nothing else would send it again.
      if (this.client?.connected) (this.ctx.transport as LiveTransport).flushOutbox({ idleOnly: true })
      await this.checkKeyFile()
      this.statusWriter?.poke() // permission_relay, queue depth
      await this.enrollment.poll() // and the app's other local request, the setup hello
      this.expiry.sync()
      this.optionCTick()
    } catch (e) {
      this.log.warn('poll failed', { error: (e as Error).message })
    }
  }

  /** Once per process: the owner switched tool-prompt cards on after the session started, so tell them where they will see it. */
  private tellRelayNeedsRestart() {
    if (this.relayRestartTold || !this.ctx.permission.needsRestart) return
    this.relayRestartTold = true
    void postSystemNotice(this.ctx, RELAY_RESTART_NOTICE).catch((e) => {
      this.relayRestartTold = false // not posted: try again at the next poll
      this.log.warn('relay restart notice not posted', { error: (e as Error).message })
    })
  }

  /** Option C (docs/OPTION-C.md): workers.status for the app and the governor. */
  optionCTick() {
    const r = this.router
    if (!r || this.ctx.mode !== 'live') return
    this.ctx.dialogs?.tick()
    this.ctx.session.pollMain()
    // a server of Main's session that needs a sign-in gets its card (mcp-signin-cards.ts): never rejects
    if (this.ctx.env.mainSdk) void raiseMcpSignInCards(this.ctx)
    const now = this.clock.now()
    const sdk = this.ctx.env.mainSdk ? sdkMainState(this.ctx.paths.home, now)?.state : undefined
    r.tick(
      (status) => this.ctx.transport.sendEphemeral(frames.workersStatusFrame(now, status)),
      (state) => this.ctx.transport.sendEphemeral(frames.sessionStateFrame(now, state, this.relayFeatureNames)),
      sdk?.session_id,
    )
    // a thread session's newer usage reading changes what main's state says: send it now, not at the mod's next change
    const main = withSdkMainTurn(this.ctx.mod.liveState(), sdk)
    mcpServersTick(this.ctx, sdk?.session_id, now, this.relayFeatureNames)
    if (main && this.ctx.usage) {
      const out = this.ctx.usage.forApp(main, now)
      const key = JSON.stringify(sdk ? out : out.rate_limits)
      if (key !== this.usageSentKey) {
        this.usageSentKey = key
        this.ctx.transport.sendEphemeral(frames.sessionStateFrame(now, out, this.relayFeatureNames))
      }
    }
  }

  /** Worker mode: connect to main's hub (server.ts calls this once MCP is initialized). */
  startWorker(): Promise<boolean> {
    return this.hubClient?.connect() ?? Promise.resolve(false)
  }

  /** `talos-app rotate` swapped bridge.key: reconnect with the new key (closing the old socket first, so no 4409). */
  private async checkKeyFile() {
    if (this.after.keyless) return // a key-less process (a thread session, a command) never reads a key
    const m = mtimeMs(this.paths.bridgeKey)
    if (m === this.keyMtime) return
    this.keyMtime = m
    const k = await loadKeyFile(this.paths.bridgeKey).catch(() => undefined)
    if (!k || k.keyId === this.keyRef?.keyId) return
    this.keyRef = k
    this.log.info('bridge key changed; reconnecting', { key_id: k.keyId })
    await this.client?.restartNow()
  }

  /**
   * 4409: a newer bridge took over. This process stays whole, like a live bridge whose socket dropped (replies and cards still go
   * over signed HTTP), and its socket asks back in on the backoff as a standby (relay-client.ts). What it must not do while
   * another bridge owns the key is paused here and restored by `rejoin`.
   */
  private pauseSuperseded() {
    if (this.superseded) return
    this.superseded = true
    const { ctx } = this
    ctx.superseded = true
    this.log.warn('superseded', {})
    // D47: one last `superseded` snapshot, then no more writes (a newer bridge may own the file now)
    this.statusWriter?.supersede()
    this.silence?.stop() // superseded on purpose: this bridge is no longer supposed to hold the relay socket
    // the newer bridge files problems now; this one must not write into the same folder
    this.ctx.problems?.stop()
    this.tripwire?.stop()
    this.log.setErrorTap?.(null)
    ctx.permission.closeAll()
    void ctx
      .emit(
        systemNotification({
          thread: defaultThreadRef(ctx),
          text: 'Another bridge connected with this key. This session receives no app messages until that bridge is gone and this one reconnects; replies still work.',
          ts: new Date(this.clock.now()).toISOString(),
          id: 'superseded',
        }),
      )
      .catch(() => {})
  }

  /** The socket took the empty slot again: what `pauseSuperseded` stopped starts again, and the agent hears it. */
  private rejoin() {
    this.superseded = false
    const { ctx } = this
    ctx.superseded = false
    this.log.info('rejoined after being superseded', {})
    // a bridge in the same home took the hub socket file away while this one was paused: listen on a fresh one
    if (this.hub && !existsSync(this.hub.path))
      void this.hub
        .close()
        .then(() => this.hub?.start())
        .catch((e) => this.log.warn('hub socket not restarted', { error: (e as Error).message }))
    this.statusWriter?.resume()
    this.silence?.start()
    ctx.problems?.start()
    this.tripwire?.start()
    if (ctx.problems) this.log.setErrorTap?.(ctx.problems.tap)
    void ctx
      .emit(
        systemNotification({
          thread: defaultThreadRef(ctx),
          text: 'This session is connected to the app again; app messages reach it once more.',
          ts: new Date(this.clock.now()).toISOString(),
          id: 'superseded-over',
        }),
      )
      .catch(() => {})
  }

  private async inboundSettled(): Promise<void> {
    if (this.inbound)
      await within(
        this.inbound.idle().catch(() => {}),
        INBOUND_SETTLE_CAP_MS,
      )
  }

  private stopTimers(final = true) {
    this.stopped = true
    if (this.pollTimer) this.clock.clearTimeout(this.pollTimer)
    if (this.debounce) this.clock.clearTimeout(this.debounce)
    this.pollTimer = this.debounce = null
    this.ctx.schedules?.stop(final)
    this.ctx.dialogs?.stop()
    this.ctx.questions?.closeAll()
    this.ctx.peers?.stop()
    this.ctx.slackBots?.stop()
    this.ctx.term?.stopAll('restart') // a stop closes every view; the pages are told while the socket is still up
    void this.ctx.apps?.stop().catch(() => {})
    this.stopMemory()
    for (const w of this.watchers) w.close()
    this.watchers = []
    this.expiry.cancelAll()
  }

  async stop(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // Before anything is awaited: nothing more goes to the agent, no frame is taken up or acked, and undo holds end without a row.
    this.ctx.closing = true
    this.ctx.undo?.abandon()
    this.statusWriter?.stop()
    this.ctx.permission.closeAll()
    this.stopTimers()
    const browserEnded = this.ctx.browser?.dispose() // the shared browser runs on for the next bridge (browser/chrome.ts)
    this.health?.stop()
    this.silence?.stop()
    this.ctx.problems?.stop()
    this.tripwire?.stop()
    this.log.setErrorTap?.(null)
    this.ctx.mod.close()
    this.ctx.session.close()
    this.router?.close()
    this.router?.sessionErrors.stop.close() // the stop watch's re-check timers (router/stop-watch.ts)
    this.hubClient?.close()
    await this.hub?.close().catch(() => {})
    ;(this.ctx.search as Partial<SearchServiceHandle> | undefined)?.stop?.()
    this.ctx.speak?.stop?.() // a voice command kept warm between read-aloud pieces
    // A hand-over already made when stop began finishes its books (seen, consumed) before the store closes, or the relay would
    // replay a message the agent has. Waiting work is refused now; a handler stuck on something else is not waited for past the cap.
    await this.inboundSettled()
    await this.results.settled(RESULT_WRITE_CAP_MS)
    await this.after.stopDelay?.()
    await this.client?.stop()
    await Promise.all([browserEnded, this.ctx.schedules?.childrenEnded()]) // the second: a killed scheduler call's last look at its group (2 s at most)
    // nothing may touch the store after it closes; a stuck write must not hang shutdown (the injected clock never fires its timeouts)
    await Promise.race([
      this.ctx.schedules?.idle().catch(() => {}),
      new Promise<void>((r) => setTimeout(r, 3000).unref?.()),
    ])
    try {
      this.ctx.store.close()
    } catch {
      // already closed
    }
  }
}
