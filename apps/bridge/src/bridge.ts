// Assembles the bridge: live (socket + inbound pipeline + timers) or headless (signed HTTP only).

import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import {
  AGENTS_FEATURE,
  neutralizeControlTags,
  projectOf,
  SPEAK_AHEAD_FEATURE,
  supervisorFresh,
} from '@talos-app/protocol'
import { defaultKeychainRunner, ServerSecrets } from './apps/keychain.ts'
import { AppService } from './apps/service.ts'
import { attestHandler } from './attest.ts'
import { backfillCardRows, tellOwnerHistoryKeptAside } from './bridge-housekeeping.ts'
import type { BridgeOptions } from './bridge-options.ts'
import { pruneAll, queueSignals, toAgent } from './bridge-upkeep.ts'
import { createBrowserService } from './browser/wiring.ts'
import { bugContextFor } from './bug-context/service.ts'
import { CardExpiry } from './card-expiry.ts'
import { CardLedger } from './cards-ledger.ts'
import { noteChatKeep } from './chat-keep.ts'
import { BridgeTransport, proofOpts } from './cli-link.ts'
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
import { openWatch, quietWatch, quietWatchFile, WatchQueue } from './fs-watch.ts'
import { ensureDir, mtimeMs } from './fsutil.ts'
import { Handsfree } from './handsfree/service.ts'
import { bridgeFeatures } from './handshake.ts'
import { HealthMonitor } from './health/monitor.ts'
import { historyRelay } from './history-move.ts'
import { openHistoryOrKeepAside } from './history-recover.ts'
import { openHistory } from './history-store.ts'
import { homeNews } from './home-news.ts'
import { HubClient } from './hub/client.ts'
import { HubServer } from './hub/server.ts'
import { Inbound } from './inbound.ts'
import { peerFrames } from './inbound-peer.ts'
import { restartForCertificates } from './join-restart.ts'
import { keylessMedia } from './keyless-media.ts'
import { commitRotation, type KeyMaterial, loadBridgeKey, loadKeyFile } from './keys.ts'
import { agentDirFromEnv } from './last-good.ts'
import { startLocalOnly, watchOwnAddress } from './local-only.ts'
import { createLogger, type Logger } from './log.ts'
import { macCertificatesRead } from './mac-network.ts'
import { startMainCards } from './main-cards-wiring.ts'
import { deliverMain, mainEmitter, replayMainInbound } from './main-inbound.ts'
import { bugReportWake, makeMainWake, noticeRef, retryMainWake } from './main-wake/wiring.ts'
import { sdkMainState, withSdkMainTurn } from './main-wake.ts'
import { mcpAddedFor } from './mcp-added/service.ts'
import { MediaStore } from './media.ts'
import { MediaRetention } from './media-retention.ts'
import { shareNotesOnce } from './memory/cli.ts'
import { installMemory } from './memory/install.ts'
import { memoryRootsFor } from './memory/roots.ts'
import { installSearchLater } from './memory/search-later.ts'
import { fileKeyStore, ModLink } from './mod/link.ts'
import { NewCertificates } from './new-certificates.ts'
import { type Notification, systemNotification } from './notify.ts'
import { nyxHook } from './nyx-signin.ts'
import { AgentSignIn } from './other-agents/signin.ts'
import { diskFullFrame, tellAgentOfDrop } from './outbox-drop.ts'
import { clientAfterRemovals, httpAfterRemovals } from './owed-removals.ts'
import { ownServerUrl } from './own-server-files.ts'
import { withPaneRun } from './pane-run.ts'
import { notePeers } from './peer/link-poll.ts'
import { PermissionRelay, type VerdictSender } from './permission/relay.ts'
import { statusDeclaredField } from './permission/start-declaration.ts'
import { defaultApprovingPlugins } from './plugins/agent-plugins.ts'
import { watchBridgeLoop } from './problems/loop-stall.ts'
import { ProblemService } from './problems/service.ts'
import { noteRelay } from './relay/auto.ts'
import { RelayWatch } from './relay-changed.ts'
import type { ReadyFrame, RelayClient } from './relay-client.ts'
import { relayFeaturesMemo } from './relay-features-memo.ts'
import { RelayReachability } from './relay-reachability.ts'
import { relaySeqMemo } from './relay-seq-memo.ts'
import { RelaySilence } from './relay-silence.ts'
import { ThreadRouter } from './router/router.ts'
import { UsagePool } from './router/usage-pool.ts'
import { ScheduleService } from './schedules/service.ts'
import { threadTraceService } from './sdk-thread/trace-service.ts'
import { createSearchService, type SearchServiceHandle } from './search/install.ts'
import { SessionControls } from './session/controls.ts'
import { type OptionCTickParts, tellMainState, tickOptionC } from './session/option-c-tick.ts'
import { allQuiet, mainSession } from './session-activity.ts'
import { SideChatDrops } from './side-chat-drop.ts'
import { loudCreate, loudStart } from './start-failure.ts'
import { StatusWriter, statusStartFacts } from './status-file.ts'
import { stepJobsOf } from './step-jobs/service.ts'
import { PendingResults, within } from './stopping.ts'
import { pauseSuperseded, rejoin, type SupersedeParts } from './superseded/pause-rejoin.ts'
import { loginEnvOf } from './supervisor/login-env-file.ts'
import { createPaneIO, createTermService } from './term/wiring.ts'
import { callTool, toolsFor, toolsForThread } from './tools/index.ts'
import { workerStoreOf } from './tools/read-inbound.ts'
import { HttpTransport, LiveTransport } from './transport.ts'
import { Tripwire } from './tripwire.ts'
import { noteFenceFlip, noteLockFlip, noteTrustFlip } from './trust.ts'
import { BRIDGE_CLIENT_NAME, BRIDGE_COMMIT, BRIDGE_VERSION } from './version.ts'
import { installVoice } from './voice/install.ts'
import { WaitingMessages } from './waiting-messages.ts'
import { WidgetService } from './widgets/service.ts'
import { WidgetStore } from './widgets/store.ts'
import { WorkersReader } from './worker/files.ts'
import { WorkerStore } from './worker/store.ts'
import { WorkerTransport } from './worker/transport.ts'

export type { BridgeOptions }

export const PRUNE_EVERY_MS = 6 * 3600_000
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
  '"Show questions as cards" starts after your agent restarts. On your Mac, click the Talos icon at the top of the screen and choose Restart my agent. If you started your agent another way, restart it that way.'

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
  private sideChats: SideChatDrops | undefined
  private watchers: Array<{ close(): void }> = []
  private readonly pollMs: number
  private stopMemory: () => void = () => {}
  private stopSearchLater: () => void = () => {}
  private tripwire?: Tripwire
  private newCertificates?: NewCertificates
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
  private historyRelay: ReturnType<typeof historyRelay> | undefined
  /** D47: status.json for the menu bar. Live bridge only; a worker or headless process never has one. */
  private statusWriter: StatusWriter | undefined
  /** Ends the watch for a frozen event loop (problems/loop-stall.ts). */
  private stopLoopWatch: () => void = () => {}
  private emitFn?: ReturnType<typeof mainEmitter>
  /** The relay's last `ready` listed `agents/1` (docs/SUBAGENTS.md): an older relay answers `session.agents` bad_frame. */
  private relayAgents = false
  /** The readings in the last main state sent to the app (so a poll sends it again only when they change). */
  private usageSentKey = ''
  /** The last `ready.features` from the relay: what it reads decides what `session.state` may carry (frames-out.ts sessionStateFrame). */
  private relayFeatureNames: readonly string[] = []
  private readonly relayWatch = new RelayWatch(
    () => this.ctx.http.healthz(),
    () => this.syncConfig(true),
  )
  private stopped = false
  private closed = false
  /** Another bridge took over this key (4409) and this one has not rejoined (`pauseSuperseded`, `rejoin`). */
  private superseded = false
  /** D39: the unanswered-message report ran for this process (`ready` repeats on every reconnect). */
  private configRecovered = false
  private slackSendRecovered = false
  private unansweredChecked = false
  private relayRestartTold = false
  private healthyStartNoted = false
  /** The two test seams and hooks the bridge reads after its constructor: the first healthy start, and a slow stop. */
  private readonly after: Pick<
    BridgeOptions,
    'onHealthyStart' | 'stopDelay' | 'peers' | 'slack' | 'keyless' | 'homeWatch' | 'loopWatch'
  >
  /**
   * server.ts, for each `read_inbound` request: its response is not yet written to the agent's transport. `read_inbound` claims
   * the messages it returns, so a session that is stopped between the claim and the write would strand them (a claimed message
   * is neither replayed to a worker nor fallen back to main). stop() waits, within a cap, for these writes.
   */
  readonly results = new PendingResults()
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
    let client: RelayClient | undefined
    const http = httpAfterRemovals(env.relayUrl ?? '', getKey, opts.fetchFn, this.log, () => [this.ctx, client])
    const macWorkers = new WorkersReader(p.home)
    // what the Mac's supervisor says it can do, while its heartbeat is fresh (workers.json)
    const config = new ConfigFile(p.configJson, {
      countsArchived: () => client?.countsArchivedThreads ?? false,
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
    let hubClient: HubClient | undefined
    if (worker) {
      hubClient = new HubClient({
        sockPath: p.hubSock,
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
      transport = new LiveTransport(
        wire,
        store,
        http,
        this.clock,
        this.log,
        (row) => tellAgentOfDrop(this.ctx, row),
        () => diskFullFrame(this.ctx),
      )
    } else {
      transport = opts.keyless ? new BridgeTransport(p.hubSock, proofOpts(env)) : new HttpTransport(http, store)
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
      watches: new WatchQueue(),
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
      seen: SeenTracker.withDebt(live && !worker, store, this.clock, this.log),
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
      this.ctx.mainSession = mainSession(opts)
      this.hub = new HubServer(this.ctx, {
        store: router.store,
        keyInfo: () => (this.keyRef ? { publicKeyB64: this.keyRef.publicKeyB64, keyId: this.keyRef.keyId } : undefined),
      })
    }
    // search: the FTS5 probe decides whether `search/1` is advertised; only the live bridge reconciles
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
      // WP-V1: the health beat; advertised as health/1 once it exists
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
    if (live && !worker && this.ctx.config.config.memory_browser) {
      if (shareNotesOnce(env.home, opts.agentDir ?? agentDirFromEnv(process.env)))
        this.log.info('memory folders set up')
    }
    if (live) this.stopMemory = installMemory(this.ctx)
    // a new agent's meaning search, set up ten minutes after its first answer
    const agentDir = opts.agentDir ?? agentDirFromEnv(process.env)
    if (live && !worker && agentDir)
      this.stopSearchLater = installSearchLater({
        agentDir,
        answered: () => this.ctx.store.hasAnswered(),
        now: () => this.clock.now(),
      })
    if (live && !worker) this.ctx.memoryRoots = memoryRootsFor(this.ctx, opts.agentDir) // Settings > Memory folders
    if (live && !worker) this.ctx.mcpAdded = mcpAddedFor(this.ctx, opts.mcpAdded) // "Add a tool" (src/mcp-added/)
    // the play button on agent messages: reads a stored message aloud with the owner's own TTS command
    if (live) installVoice(this.ctx, Boolean(worker), opts)
    if (this.ctx.voiceLocal) this.ctx.handsfree = new Handsfree(this.ctx)
    // Settings, Other agents: only the owner's signed device reaches it (never in a thread session's process)
    if (live && !worker && process.platform === 'darwin')
      this.ctx.agentSignIn = new AgentSignIn({
        ...{ home: p.home, log: this.log, now: () => this.clock.now(), env: () => loginEnvOf(p.home) },
        key: () => this.keyRef,
        ...opts.agentSignIn,
      })
    if (live && !worker) this.ctx.threadTrace = threadTraceService(p.home, () => this.clock.now(), this.ctx.env.mainSdk) // Behind the curtain
    // the folder picker: folder names under home for the owner's signed device (never in a thread session's process)
    if (live && !worker) this.ctx.folders = new FolderService(folderDeps(env.home, process.env, opts.folders))
    // the Files pane, the AGENTS.md editor and uploads, for the owner's signed device (never in a thread session's process)
    if (live && !worker) installFiles(this.ctx, { talosHome: env.home, now: () => this.clock.now() }, opts)
    // messages nobody has read yet: the owner's signed device edits or withdraws them
    if (live && !worker) this.ctx.waiting = new WaitingMessages(this.ctx, workerStoreOf(this.ctx))
    // the lists the agent made: the owner's signed device reads and ticks them
    if (live && !worker)
      this.ctx.widgets = new WidgetService(
        new WidgetStore(store),
        this.clock,
        (news) => this.ctx.transport.sendEphemeral(frames.widgetStateFrame(this.clock.now(), news)),
        () => this.ctx.schedules?.lastGood ?? null,
      )
    // the bug reporter's read: versions, filed errors and the cleaned log tail, for the owner's signed device only
    if (live && !worker) this.ctx.bugContext = bugContextFor(p, () => this.clientVersion())
    // Wakes Main on the bridge's own account (a bug report, a failed job): written down first, so a restart keeps them
    if (live && !worker) this.ctx.mainWake = makeMainWake(this.ctx)
    // Problem reports: the live main bridge files them, and sees its own `error` log lines (never a worker or a headless run)
    if (live && !worker) {
      this.ctx.problems = new ProblemService({
        home: p.home,
        clock: this.clock,
        log: this.log,
        timezone: () => config.config.timezone,
        bridgeVersion: BRIDGE_VERSION,
        userHome: homedir(),
        notice: (text, agentText) => postSystemNotice(this.ctx, text, { thread: noticeRef(this.ctx), agentText }),
        fetchScreenshot: (ref) => this.ctx.media.download(ref),
        wake: bugReportWake(this.ctx),
      })
      this.log.setErrorTap?.(this.ctx.problems.tap)
      // security files changed outside the app: one line in the main thread (no agent wake-up)
      this.tripwire = new Tripwire({
        home: p.home,
        now: () => this.clock.now(),
        clock: this.clock,
        alert: (text) => postSystemNotice(this.ctx, text, { thread: noticeRef(this.ctx) }),
      })
    }
    this.enrollment = new Enrollment(this.ctx, () => opts.agentDir ?? agentDirFromEnv(process.env), this.tripwire)
    this.expiry = new CardExpiry(this.ctx)
    if (live) {
      this.ctx.expiry = this.expiry
      this.inbound = new Inbound(this.ctx, this.enrollment, this.expiry, {
        sayHello: () => void this.client?.restartNow({ keepKey: true }),
        ...opts.inbound,
      })
      const reach = new RelayReachability(env.relayUrl as string, () => ({ client, status: this.statusWriter }))
      this.newCertificates = new NewCertificates({
        now: () => this.clock.now(),
        blocked: () => reach.certificateBlocks,
        quiet: () => allQuiet(this.ctx),
        ours: macCertificatesRead,
        store,
        restart: () => restartForCertificates(this.ctx, this.log),
      })
      client = clientAfterRemovals(this.ctx, http, {
        relayUrl: env.relayUrl as string,
        loadKeys: () => this.loadKeyCandidates(),
        client: { name: BRIDGE_CLIENT_NAME, version: BRIDGE_VERSION.slice(0, 40) },
        // read at each hello: search/memory/health appear once their services are installed
        features: () => [
          ...bridgeFeatures(withPaneRun(this.ctx, () => void this.client?.restartNow({ keepKey: true }))),
          // last, so an older page goes without it: it never asks before a tap
          ...(this.ctx.speak?.available ? [SPEAK_AHEAD_FEATURE] : []),
        ],
        agentConfigRev: () => this.ctx.config.config.rev,
        clock: this.clock,
        log: this.log,
        ...(opts.random ? { random: opts.random } : {}),
        onKeyFallback: (i) => this.onKeyFallback(i),
        // the relay's last ready.features, so a restart's first hello is already the whole list (relay-features-memo.ts)
        featuresMemo: relayFeaturesMemo(this.paths.relayFeatures, env.relayUrl as string, this.log),
        seqMemo: relaySeqMemo(store, env.relayUrl as string, this.log),
        events: reach.follow({
          // The folder watches wait for the first dial to end, `ready` or not: opening them can hold the process for seconds.
          onReady: (ready) => {
            this.ctx.watches?.go()
            this.onReady(ready)
          },
          onNoDial: () => this.ctx.watches?.go(),
          // The one place that hears it, also from a relay that lost all its data: what `ready` doesn't send again anyway goes from here.
          onRelayWentBack: (w) => {
            this.log.warn('the relay went back in time (a backup was put back?)', { from: w.from_seq, to: w.to_seq })
            this.syncConfig(true)
          },
          onFrame: (raw, frame) => {
            if (frame.type === 'ack') (this.ctx.transport as LiveTransport).onAck(frame.ref, frame.seq)
            else if (frame.type === 'replay.request') this.ctx.session.resendLists(frame.ids)
            else if (frame.type === 'reply.open') this.ctx.session.noteOpen(frame.threads, frame.whole)
            else this.inbound?.onFrame(raw, frame)
          },
          onBadFrame: (raw, message) => this.inbound?.onBadFrame(raw, message),
          onDisconnect: ({ code, authed, moved }) => {
            this.ctx.watches?.go()
            this.log.info('relay socket closed', { code, authed })
            // an old or unfinished key that a move ended says nothing about the one in use
            if (moved && moved.key_id === this.keyRef?.keyId) opts.onMovedAway?.(moved)
            this.endViews()
            this.statusWriter?.poke()
          },
          onSuperseded: () => this.pauseSuperseded(),
        }),
      })
      this.client = client
      this.silence = new RelaySilence({
        url: env.alertNtfyUrl,
        connected: () => client?.connected ?? false,
        clock: this.clock,
        log: this.log,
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
            trouble: reach.trouble,
          },
          queue_depth: this.ctx.store.outboxCount(),
          unseen_oldest_at: this.ctx.seen.oldestUnseenAt(),
          last_stop_at: this.ctx.seen.lastStopAt(),
          permission_relay: this.ctx.permission.configured,
          ...statusDeclaredField(this.ctx.permission, this.ctx.env.mainSdk),
          ...queueSignals(this.ctx),
        }),
      })
      this.ctx.seen.restoreStop(this.ctx.store.kvGet('last_stop_at'))
      this.ctx.seen.onChange = () => this.statusWriter?.poke() // unseen_oldest_at
    }
  }

  /** The relay dropped its side of every view with the socket. */
  private endViews(): void {
    this.ctx.term?.endAll('mac_offline', false)
    this.ctx.browser?.endAll('ended', false)
    this.ctx.dialogs?.relayGone()
  }

  static create(opts: BridgeOptions): Promise<Bridge> {
    return loudCreate(opts, async () => {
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
    })
  }

  get live(): boolean {
    return this.ctx.mode === 'live'
  }

  get tools() {
    const tools = toolsFor(this.ctx.env)
    const own = this.ctx.worker?.thread
    return own ? toolsForThread(tools, projectOf(this.ctx.config.thread(own))) : tools
  }

  /** The one way a notification reaches the agent's channel: forged `<channel …>` or other control tags in its text are neutralised here. */
  setEmit(fn: (n: Notification) => Promise<void>) {
    this.emitFn = mainEmitter(this.ctx, fn)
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

  /** Whether server.ts declares `claude/channel/permission` (read once at start; changing it needs a restart). */
  get permissionRelayEnabled(): boolean {
    return this.ctx.permission.enabled
  }

  /**
   * server.ts records what it declared to Claude Code, so status and the app can tell a switch that needs a restart. Undefined
   * records nothing (SDK Main, startDeclaration). Either way the status file is written now: `talos-app init` reads it at once.
   */
  declarePermissionRelay(declared: boolean | undefined) {
    if (declared !== undefined) this.ctx.permission.markDeclared(declared)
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
    const { client } = this
    if (client) loudStart(this.paths.home, this.log, () => this.startLive(client))
  }

  private startLive(client: RelayClient) {
    this.stopLoopWatch()
    this.stopLoopWatch = watchBridgeLoop(this.ctx, this.after.loopWatch)
    if (!this.ctx.env.relayUrl) {
      this.ctx.watches?.go() // no hello to wait for
      this.ctx.permission.sweepStale() // cards of the process before this one: nobody waits for their answer any more
      this.ctx.questions?.sweepStale()
      this.inbound?.sweepInterrupted()
      const { statusWriter, hub, router, log, ctx, watchers, inbound } = this
      return startLocalOnly(statusWriter, hub, router, log, ctx, watchers, inbound, () => this.localLook())
    }
    assertSecureRelayUrl(this.ctx.env.relayUrl)
    client.onNyxCallback ??= nyxHook(this.ctx, client) // Memory > Nyx: nyx-read/1 is listed once memory.nyx_url is saved
    client.onAttest ??= attestHandler(() => this.keyRef, this.ctx.env.relayUrl, this.paths, this.clock)
    this.prune()
    backfillCardRows(this.ctx)
    this.ctx.permission.sweepStale()
    this.ctx.questions?.sweepStale()
    this.inbound?.sweepInterrupted() // before the socket: a replayed tap must find its marker already settled
    if (this.ctx.mode === 'live') stepJobsOf(this.ctx) // before any session can ask for a card: marks the jobs this restart cut off
    this.ctx.config.markUnsynced() // force the first config.sync after ready
    void replayMainInbound(this.ctx, this.emitFn)
    this.historyRelay = historyRelay(this.ctx.store, this.ctx.env.relayUrl, () => this.ctx.http.descriptor(), this.log)
    client.start()
    const own = watchOwnAddress(this.ctx, this.log)
    if (own) this.watchers.push(own)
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
    const news = homeNews(this.paths.home)
    const hit = (key: string) => {
      this.hits[key] = (this.hits[key] ?? 0) + 1
      this.pokePoll(news(key !== this.paths.home)) // a heartbeat written in home is an event too
    }
    // the owner's y/N lands in enroll-pending/ (a non-recursive watch of home never sees it), so watch both
    if (this.after.homeWatch !== false) {
      for (const dir of [this.paths.home, this.paths.enrollPending, this.paths.onboardingDir])
        this.watchers.push(
          openWatch(
            this.ctx.watches,
            () => quietWatch(dir, () => hit(dir)),
            () => this.pokePoll(news(true)), // an answer, a new key or an edit from before this watch stood
            dir === this.paths.home, // ahead of the notes and the apps, which queued before it: a new key shows up here
          ),
        )
      // the folder watch misses an edit made in place and is late under load; the file itself is looked at every second
      this.watchers.push(quietWatchFile(this.paths.configJson, () => hit(this.paths.configJson)))
    }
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
    const placed = this.historyRelay?.onReady(ready.server_seq) // first: before this connection's numbers reach the history
    if (placed) this.inbound?.readsAfter(placed)
    try {
      ctx.store.kvSet('last_connect_at', new Date(this.clock.now()).toISOString())
    } catch (e) {
      // a full disk: what waits still goes out; the once-only work below is left to the next `ready`
      ;(ctx.transport as LiveTransport).flushOutbox()
      throw e
    }
    this.statusWriter?.poke()
    ctx.config.reloadIfChanged()
    this.relayFeatureNames = ready?.features ?? []
    this.ctx.session.setRelayFeatures(ready?.features ?? [])
    this.router?.setRelayFeatures(ready?.features ?? [])
    ctx.permission.setRelayFeatures(ready?.features ?? [])
    this.router?.resendStatus()
    // before anything held: a held reply sends a push, and its icon number counts the threads that wait on the owner (#2161)
    this.sendWorkersStatus()
    // waiting cards before the outbox: an update queued for a card the relay has lost must find the card there again
    ;(ctx.transport as LiveTransport).resendWaitingCards()
    // resend what the relay never acked first, so the fresh config.sync below is not sent twice
    ;(ctx.transport as LiveTransport).flushOutbox()
    ;(ctx.transport as LiveTransport).flushSeen()
    // an updated relay only has what the build before it kept of the config
    this.syncConfig(this.relayWatch.onReady(ready.features ?? [], this.client?.sentFeatures ?? []))
    this.noteTrust()
    this.expiry.sync()
    ctx.usage?.setRelayFeatures(ready?.features ?? [])
    this.usageSentKey = '' // the relay may read `as_of` now (or no longer): main's state goes again at the next poll
    this.inbound?.onReady(ready.features ?? [], ready.server_seq)
    this.reportUnanswered()
    // once per process, like the report above: a damaged history was kept aside at start, and the owner is told at the first ready
    if (!this.historyKeptAsideTold) {
      this.historyKeptAsideTold = true
      void tellOwnerHistoryKeptAside(ctx)
      if (ownServerUrl(ctx.env.home))
        void import('./own-server.ts')
          .then((m) => m.sayOwnServerNews(ctx))
          .catch((e) => this.log.warn('own server notice not posted', { error: (e as Error).message }))
    }
    this.health?.onReady()
    ctx.widgets?.onReady(ready?.features ?? [])
    ctx.schedules?.onReady(ready?.features ?? [])
    ctx.configProposals?.setRelayFeatures(ready?.features ?? [])
    ctx.slackBots?.onReady(ready?.features ?? [])
    ctx.dialogs?.setRelayFeatures(ready?.features ?? [])
    ctx.screenConsent?.setRelayFeatures(ready?.features ?? [])
    if (!this.slackSendRecovered && ctx.slackReply) {
      this.slackSendRecovered = true // once per process, like the settings cards below
      void ctx.slackReply
        .recover()
        .catch((e) => this.log.warn('slack reply card recovery failed', { error: (e as Error).message }))
    }
    void ctx.pageShare
      ?.recover()
      .catch((e) => this.log.warn('share card recovery failed', { error: (e as Error).message }))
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

  /** D39: once per process (`ready` fires on every reconnect, and a plain socket drop is not a session that died), and again while Main is at one. */
  private reportUnanswered() {
    if (this.unansweredChecked) return
    this.unansweredChecked = true
    void reportUnansweredFromEarlierRuns(this.ctx)
      .catch((e) => {
        this.log.warn('unanswered messages not looked at', { error: (e as Error).message })
        return true
      })
      .then((again) => {
        this.unansweredChecked = !again
      })
  }

  /** What each session waits on, now and not at the next poll. A failure is left to that poll: `ready` has more to do. */
  private sendWorkersStatus() {
    try {
      const now = this.clock.now()
      const main = this.ctx.env.mainSdk ? sdkMainState(this.ctx.paths.home, now)?.state.session_id : undefined
      this.router?.sendStatus((s) => this.ctx.transport.sendEphemeral(frames.workersStatusFrame(now, s)), main)
    } catch (e) {
      this.log.warn('workers.status not sent at ready', { error: (e as Error).message })
    }
  }

  /** `again`: also when it did not change. */
  private syncConfig(again = false) {
    const { ctx } = this
    if (this.stopped || this.closed) return
    if (again) ctx.config.markUnsynced()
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

  /** Retention: old history rows, the log, and TTS audio and upload copies past their time (bridge-upkeep.ts). */
  private prune() {
    this.lastPrune = this.clock.now()
    pruneAll(this.ctx, this.paths, this.router?.store, this.lastPrune, this.log)
  }

  private pruneWhenDue() {
    if (this.clock.now() - this.lastPrune > PRUNE_EVERY_MS || this.clock.now() < this.lastPrune) this.prune()
  }

  /** How long chats and files are kept. Its own try: a store error here must never skip the rest of the poll. */
  private tickMedia() {
    try {
      if (this.mediaRetention) noteChatKeep(this.ctx)
      this.mediaRetention?.tick()
      void this.ctx.speak
        ?.sweep?.()
        .catch((e) => this.log.warn('read-aloud audio not put away', { error: (e as Error).message }))
    } catch (e) {
      this.log.warn('media retention tick failed', { error: (e as Error).message })
    }
  }

  /** A trust mode flip is said out loud in the thread, whether it happened while the bridge ran or while it was down. */
  private noteTrust() {
    const flips = { trust: noteTrustFlip, lock: noteLockFlip, fence: noteFenceFlip }
    const notes = this.ctx.env.relayUrl ? { ...flips, peer: notePeers, relay: noteRelay } : flips
    for (const [what, note] of Object.entries(notes))
      void note(this.ctx).catch((e) => this.log.warn(`${what} note failed`, { error: (e as Error).message }))
  }

  private pokePoll(news: () => boolean) {
    if (this.debounce) this.clock.clearTimeout(this.debounce)
    this.debounce = this.clock.setTimeout(() => {
      if (news()) void this.poll()
    }, 200)
  }

  /** The part of `poll` that a computer without a relay needs. */
  private async localLook() {
    if (this.stopped) return
    this.pruneWhenDue()
    this.ctx.config.reloadIfChanged()
    this.noteTrust()
    this.tickMedia()
    this.ctx.permission.reconcile()
    this.reportUnanswered() // before the replay: what is still in the inbox is not lost
    await replayMainInbound(this.ctx, this.emitFn)
    await this.ctx.seen.resendToMain(this.ctx, (n) => this.deliver(n))
    await retryMainWake(this.ctx)
    this.statusWriter?.poke()
    await this.enrollment.poll()
    this.expiry.sync()
    this.ctx.session.pollStop()
  }

  /** Everything shared through files: config edits, key rotation, enrollment answers, cards from headless jobs. */
  async poll() {
    if (this.stopped) return
    this.pruneWhenDue()
    try {
      // A row the relay never acked stays queued; on a link that stayed up nothing else would send it again. First: on a full disk a step below throws.
      if (this.client?.connected) (this.ctx.transport as LiveTransport).flushOutbox({ idleOnly: true })
      this.ctx.config.reloadIfChanged()
      this.sideChats ??= new SideChatDrops(this.ctx, (m, x) => this.log.warn(m, x))
      this.sideChats.look(!!this.client?.connected) // a change it writes is sent just below
      // not gated on the reload: an earlier reader (or an in-bridge write) may already have taken the change
      if (this.client?.connected) this.syncConfig()
      this.noteTrust()
      this.tickMedia()
      this.ctx.permission.reconcile()
      // a fleet message a thread's own session queued (another process) is sent now, not at the outbox's next timer
      void this.ctx.peers?.drain()
      if (this.inbound) {
        peerFrames.retryHeldPeers.call(this.inbound) // peer messages held while the inbox list could not be read
        peerFrames.retryHeld.call(this.inbound) // the ones that did not fit in memory are asked for again
      }
      await replayMainInbound(this.ctx, this.emitFn)
      if (this.statusWriter) await this.ctx.seen.resendToMain(this.ctx, (n) => this.deliver(n))
      await retryMainWake(this.ctx) // a wake Main's channel refused is sent again
      this.tellRelayNeedsRestart()
      void this.newCertificates
        ?.look()
        .catch((e) => this.log.warn('certificates not read', { error: (e as Error).message }))
      if (this.client?.connected) this.reportUnanswered()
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
    tickOptionC(this.optionCParts())
  }

  private optionCParts(): OptionCTickParts {
    return {
      ctx: this.ctx,
      router: this.router,
      relayFeatureNames: this.relayFeatureNames,
      usageSentKey: this.usageSentKey,
      rememberUsageKey: (key) => {
        this.usageSentKey = key
      },
    }
  }

  /** The supervisor says that Main's turn began or ended (server.ts): the app hears it now. */
  mainChanged() {
    if (this.stopped || this.closed || this.superseded || !this.live || !this.router) return
    try {
      tellMainState(this.optionCParts())
    } catch (e) {
      this.log.warn('main state not sent', { error: (e as Error).message }) // the next poll sends it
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
    pauseSuperseded(this.supersedeParts())
  }

  private supersedeParts(): SupersedeParts {
    return {
      ctx: this.ctx,
      log: this.log,
      statusWriter: this.statusWriter,
      silence: this.silence,
      tripwire: this.tripwire,
      hub: this.hub,
      tell: (text, id) => {
        const ts = new Date(this.clock.now()).toISOString()
        return this.ctx.emit(systemNotification({ thread: defaultThreadRef(this.ctx), text, ts, id }))
      },
    }
  }

  /** The socket took the empty slot again: what `pauseSuperseded` stopped starts again, and the agent hears it. */
  private rejoin() {
    this.superseded = false
    rejoin(this.supersedeParts())
  }

  private stopTimers() {
    this.stopped = true
    if (this.pollTimer) this.clock.clearTimeout(this.pollTimer)
    if (this.debounce) this.clock.clearTimeout(this.debounce)
    this.pollTimer = this.debounce = null
    this.ctx.schedules?.stop()
    this.ctx.dialogs?.stop()
    this.ctx.questions?.closeAll()
    this.ctx.peers?.stop()
    this.ctx.slackBots?.stop()
    this.ctx.term?.stopAll('restart') // a stop closes every view; the pages are told while the socket is still up
    void this.ctx.apps?.stop().catch(() => {})
    this.stopMemory()
    this.stopSearchLater()
    for (const w of this.watchers) w.close()
    this.watchers = []
    this.expiry.cancelAll()
  }

  async stop(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // Before anything is awaited: nothing more goes to the agent, and no frame is taken up or acked.
    this.ctx.closing = true
    this.ctx.folderDrop?.stop()
    this.stopLoopWatch()
    this.statusWriter?.stop()
    this.ctx.permission.closeAll()
    this.ctx.threadNamer?.close()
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
    this.ctx.agentSignIn?.close()
    this.ctx.handsfree?.stop('shutdown')
    this.ctx.speak?.stop?.() // a voice command kept warm between read-aloud pieces
    // A hand-over already made when stop began finishes its books (seen, consumed) before the store closes, or the relay would
    // replay a message the agent has. Waiting work is refused now; a handler stuck on something else is not waited for past the cap.
    if (this.inbound)
      await within(
        this.inbound.idle().catch(() => {}),
        INBOUND_SETTLE_CAP_MS,
      )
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
