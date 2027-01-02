import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { MAIN_RESTART, type MainStatus, type SessionInventoryT } from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import { type Clock, realClock } from '../clock.ts'
import { companyRule } from '../company-rules.ts'
import { loadEnv } from '../config.ts'
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { MainQueueAge } from '../main-inbound.ts'
import { MAIN_AGENTS_FILE, MAIN_LIVE_FILE, MAIN_LIVE_REFRESH_MS, MAIN_POINTER, mainWake } from '../main-wake.ts'
import { noteInit } from '../nyx-agents/entry.ts'
import { accountReport } from '../readiness-account.ts'
import { MainDebtGate } from '../reply-debt-turn.ts'
import { limitFromEvent, rememberLimit, type UsageLimitHit } from '../router/stop-reason-words.ts'
import { withoutCanUseToolShadowedWarning } from '../sdk-thread/ask-wire.ts'
import { type AccountProblemCode, accountProblem, accountSentence } from '../sdk-thread/checks.ts'
import { fitContext } from '../sdk-thread/context-meter.ts'
import { type OwnTimer, withCronWatch } from '../sdk-thread/cron-hook.ts'
import { DEFAULT_BOUNDS, stopGroup } from '../sdk-thread/group.ts'
import { APP_AWAY } from '../sdk-thread/host-gate.ts'
import { type SdkInput, userText } from '../sdk-thread/input.ts'
import { LiveReply } from '../sdk-thread/live-reply.ts'
import { type MainAskCards, MainAsks } from '../sdk-thread/main-asks.ts'
import { claudeInput } from '../sdk-thread/next-message.ts'
import type { SdkQuery, SdkQueryFn } from '../sdk-thread/port.ts'
import { MAIN_CHAT, RemoteControl } from '../sdk-thread/remote-control.ts'
import { withReplyHold } from '../sdk-thread/reply-hold.ts'
import { bounded, exitOf } from '../sdk-thread/runner-util.ts'
import { SlashReply } from '../sdk-thread/slash-reply.ts'
import { type StartDiag, startFailureFields } from '../sdk-thread/start-diag.ts'
import { echoedUuids } from '../sdk-thread/steer.ts'
import { emptyTaskNotification } from '../sdk-thread/stop-reason.ts'
import { mainTraceStore } from '../sdk-thread/trace-service.ts'
import { takeMainCommand } from '../session/sdk-main-command.ts'
import { takeMainControl } from '../session/sdk-main-control.ts'
import { type commandsOfMessage, writeMainInventory } from '../session/sdk-main-inventory.ts'
import { rewindFile } from '../session/sdk-main-rewind.ts'
import { keepMainReset } from '../wake-me/limit-reset.ts'
import { buildMainEnv } from './launch-env.ts'
import { AddedMcpSync } from './main-added-mcp.ts'
import { MainAgentsHost } from './main-agents-host.ts'
import { AppSpeaksWatch, FALLBACK_REASONS } from './main-app-speaks.ts'
import { MainBridge } from './main-bridge.ts'
import { cutMarkerFresh, MainContinuation } from './main-continuation.ts'
import type { MainDeps } from './main-deps.ts'
import { MainFirstRequest } from './main-first-request.ts'
import { dropHelpersNote, readLostHelpers, restartWords } from './main-helpers-note.ts'
import { type KitWay, kitLoaded, prepareMainKit, trustMainFolder } from './main-kit.ts'
import { MainLastReply } from './main-last-reply.ts'
import { MainLiveStamp } from './main-live-stamp.ts'
import { MAIN_HOLD_RETRY_S } from './main-mac-host.ts'
import { MAIN_CONNECTION_WARNING } from './main-mcp-scope.ts'
import { followMainMode, restoredMainMode } from './main-permission-state.ts'
import { MainReach } from './main-reach.ts'
import { noteMainRewind, takeMainRewind } from './main-rewind.ts'
import { mainSpawn } from './main-sdk-child.ts'
import { answerMainCommand, shareMainCommands } from './main-sdk-command.ts'
import { launchConfigDir } from './main-sdk-config-dir.ts'
import { MainPermissionFollow, mainResultLine, resultLimit } from './main-sdk-control.ts'
import { beatWhile, ownerRequestPending, readProcessRecord, readyMainHome } from './main-sdk-fs.ts'
import { type EndReason, MAIN_INIT_MS, MainOwnWaits } from './main-sdk-limits.ts'
import { republishDue, tellAuthExpired, tellStopLine } from './main-sdk-lines.ts'
import { MainMcpSignIn } from './main-sdk-mcp.ts'
import { MainMcpList } from './main-sdk-mcp-list.ts'
import { mainSdkOptions } from './main-sdk-options.ts'
import { mainContextFile, mainRecorders } from './main-sdk-recorders.ts'
import { adoptFresh, type FreshStart, freshStart, START_AGAIN, startFailure, stillWanted } from './main-sdk-recovery.ts'
import { MainInUse, mainSettings } from './main-sdk-settings.ts'
import { MainMcpSkip } from './main-sdk-skip.ts'
import { MainSteerMove } from './main-steer-move.ts'
import { stopHookHasWork, writeNoTasks } from './main-stop-hooks.ts'
import { API_UNREACHABLE_LINE, MainStreamWatch } from './main-stream-watch.ts'
import { MainTurnMarker } from './main-turn-marker.ts'
import { backoffDelay, CrashLoop, nextAttempt } from './restart-rules.ts'
import { isSessionId } from './session-id.ts'
import { blockerText } from './takeover.ts'
import { lastFlagValue } from './worker-policy.ts'

export class MainSdkHost {
  private state: MainStatus = { phase: 'idle', sessionId: null, panePid: null, bridgeLive: false, restarts: [] }
  private process: { pid: number; start: string } | null = null
  private readonly processFile: string
  private recheckUntil = 0
  private reapInFlight = false
  private blockedStop: EndReason | undefined
  private reaping: Promise<boolean> = Promise.resolve(true)
  private child: SdkQuery | null = null
  /** What the current child's stderr and exit say (start-diag.ts), for a start that fails. */
  private diag: StartDiag | undefined
  private readonly asked: MainAsks
  private input: SdkInput | null = null
  private env: Record<string, string> | null = null
  private savedAt?: { agentDir: string; configDir: string }
  private readonly crons = { hasCrons: false, timers: undefined as OwnTimer[] | undefined }
  private readonly remote = new RemoteControl({
    home: () => this.env?.TALOS_APP_HOME ?? this.home,
    chat: MAIN_CHAT,
    clock: realClock,
    audit: (event, fields) => this.d.audit(event, fields),
    say: (text) => this.d.tell?.({ kind: 'sdk_line', text }),
  })
  private owed = false
  /** The running turn's own words already tell Main to read what is owed, so no second line does. */
  private toldToRead = false
  private readonly debt = new MainDebtGate({
    deps: () => this.d,
    home: () => this.env?.TALOS_APP_HOME ?? this.home,
    asked: () => this.asked.asks.takeRaised(),
    held: () => this.agents?.holdsCompletion() ?? false,
    heldUntil: (at) => this.agents?.heldUntil(at) ?? null,
    superseded: () => this.halted || this.owed || !!this.queuedPointer, // the gate adds a fresh wake
    nudge: (text) => this.send(text),
    stopNoted: () => this.marker.mark(),
  })
  private queuedPointer: string | undefined
  /** A long command is moved to the background when a pointer waits behind it (main-steer-move.ts, #1660). */
  private readonly steerMove = new MainSteerMove({
    clock: realClock,
    audit: (e, f) => this.d.audit(e, f),
    pointer: () => this.queuedPointer,
    taken: () => (this.queuedPointer = undefined),
    cardOpen: (id) => this.asked.asks.pending().includes(id),
    live: (c) => c === this.child && !this.halted && this.state.phase === 'running',
  })
  /** An idle turn that starts with the owner's message itself (main-first-request.ts), unless that is switched off. */
  private readonly first = new MainFirstRequest({
    audit: (e, f) => this.d.audit(e, f),
    home: () => this.env?.TALOS_APP_HOME ?? this.home,
    read: (uuid) => this.bridge.readFirst(uuid),
    idle: () =>
      this.busy || this.halted || this.pendingStops || this.state.phase !== 'running'
        ? undefined
        : (this.child ?? undefined),
    start: (text, uuid) => this.sendOwed(text, uuid),
    pointer: () => this.sendOwed(MAIN_POINTER),
    nothing: () => {
      this.owed = false
      this.d.audit('main_nothing_waits')
    },
  })
  /** Ends a turn at the reply marked as its last (main-last-reply.ts), unless that is switched off. */
  private readonly last = new MainLastReply((e, f) => this.d.audit(e, f))
  private epoch = randomUUID()
  private commandsSeq = 0
  private inventory: SessionInventoryT | undefined // the `/` list last shared: rewritten under each new epoch
  readonly bridge: MainBridge
  private busy = false
  // the open turn answers a message Talos sent (not one a background notification started): only its own result may end it
  private foreground = false
  // the uuid of the message that opened the foreground turn: a result that echoes it is that turn's own result, whatever its origin
  private sentUuid: string | undefined
  private readonly marker: MainTurnMarker
  /** `run/main-sdk-live` (main-wake.ts): the child's pid and when it was last said, for the Mac app. */
  private liveFile: string | undefined
  private contextFile: string | undefined
  /** SDK Main's tasks and subagents for the Your agent sheet (main-agents-host.ts). */
  private agents: MainAgentsHost | undefined
  private liveAt = 0
  private readonly stamp = new MainLiveStamp({ wallMs: () => this.d.wallMs(), audit: (e) => this.d.audit(e) })
  private drained: (() => void) | undefined
  private shutdown: Promise<unknown> | undefined
  private assistantUuid: unknown
  private authTold = false // this turn told the owner to sign in: its result posts no stop line
  /** Also the host's side of `/model x` and `/effort x` (main-sdk-settings.ts). */
  private readonly inUse = new MainInUse(
    () => this.child,
    () => this.writeLive(),
  )
  private watch = new MainStreamWatch()
  private readonly reach = new MainReach()
  private queueAge?: MainQueueAge
  private trace?: ReturnType<typeof mainTraceStore>
  private live?: LiveReply // the reply as it is written (#1720)
  private permissionLife = new AbortController()
  private readonly permission = new MainPermissionFollow()
  /** The tools added from the app, kept in step with the live query (main-added-mcp.ts). */
  private addedMcp: AddedMcpSync | undefined
  private answeringCommand = false
  /** Catches the CLI's own answer to a typed command (sdk-thread/slash-reply.ts). */
  private readonly reply = new SlashReply(undefined, () => this.child)
  private readonly mcp = new MainMcpSignIn({
    home: () => this.env?.TALOS_APP_HOME ?? this.home,
    epoch: () => this.epoch,
    wallMs: () => this.d.wallMs(),
    audit: (e, f) => this.d.audit(e, f),
    current: () => this.child,
  })
  private readonly mcpSkip = new MainMcpSkip({ wallMs: () => this.d.wallMs(), audit: (e, f) => this.d.audit(e, f) })
  private readonly mcpList = new MainMcpList({
    home: () => this.env?.TALOS_APP_HOME ?? this.home,
    session: () => this.state.sessionId ?? undefined,
    wallMs: () => this.d.wallMs(),
    current: () => this.child,
    applied: () => this.addedMcp?.applyCount ?? 0,
  })
  private startedWallMs = 0
  private started = 0
  private due = 0
  private attempt = -1
  private fresh?: FreshStart
  private cleanExits: number[] = []
  private seen = false
  /** The plan's usage limit the running turn ran into (a rejected rate_limit_event): read at its result. */
  private limitHit: UsageLimitHit | undefined
  /** The limit kept past the turn (the CLI says it once): resultLimit. */
  private lastLimit: UsageLimitHit | undefined
  private readonly ownWaits = new MainOwnWaits()
  private clean = false
  /** Set while only Claude Code's lock kept the agent folder's trust from being written: tick looks again, and never takes the lock from anybody. */
  private trustLater: (() => ReturnType<typeof trustMainFolder>) | undefined
  private async trustAgain() {
    const r = await this.trustLater?.()
    if (!r || (!r.ok && r.held)) return
    this.trustLater = undefined
    if (!r.ok) this.d.audit('main_folder_trust_refused', { why: r.why })
    else if (r.wrote) this.d.audit('main_folder_trust_accepted')
  }
  private kitByPath = false // a start had the trust and still not Talos's skills: from then on they are named by their path
  private cancelInit?: () => void
  private pendingStops = 0
  private halted = false
  /**
   * After a refused start (not signed in, bad launch settings) that the owner can fix: where the wake file is and what it said, so a
   * NEW owner message starts Main again. Never a timer: an unchanged wake starts nothing, so a refusal is not retried on its own.
   */
  private refusal: { home: string; wake: string | null } | undefined
  // A Stop may arrive while another runtime operation owns the serial queue: a start that waits there ends now, not when it is done.
  requestStop() {
    this.pendingStops++
    this.cancelInit?.()
    this.bridge.cancelStart()
    return () => {
      this.pendingStops--
    }
  }
  stopPending = () => this.pendingStops > 0
  /** Why the start waits for the Mac app (seal, login environment, folder profile): '' when it does not. */
  private heldWhy = ''
  /** The clock and limit for the child's initialization; a test swaps in a fake clock. */
  initWait: { clock: Clock; ms: number } = { clock: realClock, ms: MAIN_INIT_MS }
  private readonly loop = new CrashLoop()
  private readonly chain = new MainContinuation()
  private readonly spoke = new AppSpeaksWatch()
  checkAppSpoke() {
    this.spoke.look(this.d, this.home) // a stop the app said it would speak for, which it did not (main-app-speaks.ts)
  }
  constructor(
    private readonly d: MainDeps,
    private readonly home: string,
    private readonly queryFn: SdkQueryFn = query,
    private readonly reap: typeof stopGroup = stopGroup,
    cards?: MainAskCards,
    /** A Mac: asked right before the spawn, after every await. A reason says the start must not go on (runtime or app pane changed). */
    private readonly mayLaunch?: () => Promise<string | null>,
  ) {
    this.bridge = new MainBridge(undefined, undefined, d.audit)
    this.processFile = join(home, 'launch/main-sdk-child.json')
    const now = () => ({
      session: this.state.sessionId,
      times: this.chain.snapshot(),
      reader: this.bridge.mainSession,
      stopped: this.debt.ownerStopped,
    })
    this.marker = new MainTurnMarker(d, now)
    const up = () => !!this.child && this.state.phase === 'running'
    const helper = (id: string) => up() && !!this.agents?.helperRuns(id)
    this.asked = new MainAsks(
      cards && { remote: () => this.remote.wanted, ...cards },
      () => this.busy && up(),
      d.audit,
      helper,
      (id) => this.live?.asked(id),
      (id, tool, reason) =>
        this.trace?.approval('main', { requestId: id, toolUseId: id, tool, state: 'accept', reason, by: 'talos' }),
      () => this.halted,
    )
  }
  status() {
    return { ...this.state, restarts: [...this.state.restarts], ...this.d.signInNeed?.status(this.signedOut()) }
  }
  private publishedAt = 0
  private publish() {
    // the cause is known when Main itself reports the outage: no stuck (#1786). A mark only the connect check made does not withdraw it (#2022)
    if (this.watch.apiDown && this.watch.apiSource === 'main' && this.state.needsYou?.kind === 'stuck')
      delete this.state.needsYou
    try {
      const stuck = this.state.needsYou?.kind === 'stuck' // the SDK host's own stuck: the phone's "not answering" (#1786)
      const x = {
        signin: this.signedOut(),
        apiUnreachable: this.watch.apiDown,
        apiSource: this.watch.apiSource,
        sdkStuck: stuck,
        ...this.ownWaits.extras(this.state.phase === 'running'),
      }
      this.d.publish(this.status(), { ...x, ...(this.account ? { account: this.account } : {}) })
      this.publishedAt = this.d.now()
    } catch {
      this.d.audit('publish_failed')
    }
  }
  /** What the SDK said about the account at the last start: the plan label and the refusal code (Health shows the code's sentence). */
  private account: { plan_label: string | null; problem_code: AccountProblemCode | null } | undefined
  signedOut() {
    return this.state.needsYou?.kind === 'dialog' && this.state.needsYou.dialog === 'login'
  }
  launchEnv() {
    return this.env ? { known: true, env: { ...this.env } } : null
  }
  /** The session whose SDK start found no conversation in the child's config folder: Main goes back to the pane for it (#1811). */
  missingFor: string | null = null
  turnIdle() {
    return !this.busy && !this.owed
  }
  /** No turn, and no background agent whose work, or report to the owner, would be lost if the child ended now. */
  restIdle() {
    return this.turnIdle() && !this.agents?.holdsRestart()
  }
  halt() {
    if (this.halted) return
    this.halted = true
    this.cancelInit?.()
    if (this.busy) this.marker.mark()
    const wait = this.busy
      ? bounded(
          realClock,
          new Promise<void>((r) => {
            this.drained = r
          }),
          DEFAULT_BOUNDS.graceMs,
        ).catch(() => {})
      : Promise.resolve()
    this.shutdown = wait.then(() => this.close(DEFAULT_BOUNDS.graceMs)).finally(() => this.bridge.close())
  }
  detach() {
    if (!this.shutdown) void this.close()
  }
  idle() {
    return (this.shutdown ?? this.reaping).then(() => {})
  }
  attachOrStart(allow: boolean) {
    return allow ? this.start() : Promise.resolve()
  }
  /** For main-stopped-bridge.ts: false while anything of Main is here. `up`: its bridge runs, so this host reads as after a live Stop. */
  holdStopped(up = false) {
    if (this.child || this.process || this.halted) return false
    if (up) this.state = { ...this.state, phase: 'stopped', stopReason: 'user' }
    return true
  }
  /** The owner's Start or Restart (main-runtime.ts): the tool servers left out of the last starts are tried again. */
  restartAsked() {
    this.mcpSkip.restart()
    if (this.d.macSdk?.recovery?.()) {
      this.loop.restarts = []
      this.cleanExits = []
    }
  }
  async start() {
    if (this.child || this.halted || this.state.phase === 'starting') return
    if (!(await this.reaping) && !(await this.close())) return
    this.blockedStop = undefined
    this.attempt = -1
    this.fresh = undefined
    this.recheckUntil = 0
    this.refusal = undefined
    await this.launch()
  }
  private restoreProcess() {
    const proc = readProcessRecord(this.processFile)
    if (!proc) return
    this.process = proc
    this.state.panePid = proc.pid
  }
  private waitForChannel(note: string) {
    const now = this.d.now()
    if (!this.recheckUntil) this.recheckUntil = now + 30 * 60
    this.due = now + 60
    this.releaseHold()
    this.state.note = note
    this.state.phase = 'blocked'
    this.publish()
  }
  private async launch() {
    if (this.pendingStops || this.halted) return
    const cfg = this.d.config()
    const previousPhase = this.state.phase
    const hadBlockers = !!this.state.blockers?.length
    delete this.state.blockers
    this.state = { ...this.state, phase: 'starting', bridgeLive: false, startId: randomUUID() }
    delete this.state.stopReason
    delete this.state.sdkRecoveryFailed
    this.spoke.clear()
    delete this.state.stage
    delete this.state.needsYou
    delete this.state.accountUnread
    if (!this.heldWhy) delete this.state.note
    if (!this.heldWhy && previousPhase !== 'blocked') this.publish() // a start that waits asks again every few seconds: it says so once, not each time
    let stage = 'launch settings'
    let launchClaim: string | undefined
    let resumeEnv: Record<string, string> | undefined
    try {
      if ('error' in cfg) throw new Error(cfg.error)
      const mac = this.d.macSdk
      const wait = mac?.hold(cfg.agentDir)
      if (wait) return this.hold(wait)
      const env = buildMainEnv(this.d.loginEnv(), cfg.env)
      launchConfigDir(this.d, cfg, env) // the pane's Claude config folder, which MAIN_LOGIN_ENV leaves out
      this.restoreProcess()
      if (this.process && !(await this.close()))
        return this.waitForChannel('Main is waiting for its previous process group to stop.')
      if (this.halted) return
      const holders = await this.d.takeover?.(new Set(), env)
      const blockers = holders?.filter((b) => b.resource !== 'bridge' || !this.bridge.owns(b.holderPid))
      if (this.halted) return
      if (blockers?.length) {
        this.state.blockers = blockers.map(({ resource, sessionPid, folder }) => ({ resource, sessionPid, folder }))
        if (!hadBlockers) this.d.tell?.({ kind: 'blocked', blockers, sdk: true })
        return this.waitForChannel(blockerText(blockers[0]!, true))
      }
      this.recheckUntil = 0
      // The checks above can take a while: a switch to cli, or the app's pane coming back, must not find a second Main spawned.
      const bridgeHome = resolve(cfg.agentDir, env.TALOS_APP_HOME ?? this.home)
      readyMainHome(bridgeHome, this.d)
      this.liveFile = join(bridgeHome, MAIN_LIVE_FILE)
      this.contextFile = mainContextFile(bridgeHome)
      this.agents ??= new MainAgentsHost({
        file: join(bridgeHome, MAIN_AGENTS_FILE),
        wallMs: this.d.wallMs,
        monoMs: () => this.d.now() * 1000,
        epoch: () => this.epoch,
        audit: this.d.audit,
        moved: () => this.steerMove.movedIds(),
        home: bridgeHome,
      })
      if (this.mayLaunch) {
        // Claim Main before reading the pane. The app checks this file before starting its own child.
        writeJsonAtomic(this.liveFile, { pid: process.pid, at: this.d.wallMs() }, 0o600)
        launchClaim = this.liveFile
      }
      const refused = await this.mayLaunch?.()
      if (this.halted) return
      if (refused) return this.hold(refused)
      if (this.fresh && !stillWanted(this.d, this.fresh, cfg)) this.fresh = undefined
      const fresh = this.fresh
      const id = fresh?.id ?? cfg.session.id ?? this.d.newSessionId()
      if (!cfg.session.id) this.d.saveSessionId(id)
      if (!cfg.session.id) keepMainReset(bridgeHome, undefined) // a new conversation has nothing cut off
      const saved = !fresh && this.d.sessionSaved(cfg.agentDir, id, env)
      if (saved && !cfg.session.conversationSeen) this.d.markConversationSeen?.(id)
      this.seen = saved || (!fresh && !!cfg.session.conversationSeen)
      this.state.sessionId = id
      const launch = mainSdkOptions(this.d, bridgeHome, cfg, id, this.seen, env)
      let options = launch.options
      this.reach.env = launch.reachEnv
      const restored = restoredMainMode(
        bridgeHome,
        fresh?.from ?? id,
        () => options.permissionMode ?? 'default',
        this.d.tell,
      )
      if (restored) options.permissionMode = restored
      const leftOut = this.mcpSkip.before(options, bridgeHome, cfg.agentDir) // servers the last starts hung on, left out for an hour
      if (mac) {
        const made = mac.prepare(options, cfg.agentDir, bridgeHome)
        if ('reason' in made) return this.hold(made.reason)
        options = made.options
      }
      const home = env.HOME ?? this.home
      const claudeDir = mainClaudeDir(env, home)
      this.savedAt = { agentDir: cfg.agentDir, configDir: resolve(cfg.agentDir, env.CLAUDE_CONFIG_DIR || claudeDir) }
      noteMainRewind(bridgeHome, id, options)
      const sources = options.settingSources ?? []
      const folder = { agentDir: cfg.agentDir, talosHome: bridgeHome, home, claudeDir, env }
      const trusting = trustMainFolder(sources, folder)
      // The company-rule check runs in a process of its own and needs only these two: it goes beside the bridge's start and is still awaited
      // before Claude starts (below). A start that ends early leaves it to finish alone; its answer is then not read.
      const ruleLook = (this.d.companyRule ?? companyRule)({
        env: options.env ?? {},
        cwd: cfg.agentDir,
        how: { via: 'inside' },
      })
      ruleLook.catch(() => {})
      stage = 'bridge'
      await this.bridge.attach(options, bridgeHome, this.pendingStops > 0) // a Stop may have come during the checks above
      stage = 'launch settings'
      const had = !cfg.session.id || this.seen // a new id replaces an earlier conversation, if any turn is left to settle
      // Don't release a message on a failed resume: the file itself may be damaged.
      const settleAfterInit = !!fresh || (this.seen && mac?.recovery?.())
      if (!settleAfterInit) await this.first.settle(bridgeHome, cfg.agentDir, id, claudeDir, had)
      const trust = await trusting
      if (this.halted) {
        await this.bridge.close()
        return
      }
      if (this.mayLaunch && options.mcpServers?.['talos-app']?.type === 'sdk') {
        const wait = await this.mayLaunch()
        if (wait || this.halted) {
          await this.bridge.close()
          if (wait) return this.hold(wait)
          return
        }
      }
      // A company rule that turns off Talos's protection: Main waits and never runs without it. Not a failed start: the Mac app would
      // answer that one with the pane, under the same rule. The bridge stays, so the phone can show why.
      const rule = await ruleLook
      if (this.halted) return this.bridge.close()
      if (rule && !this.pendingStops) {
        this.bridge.endSession()
        if (rule !== this.heldWhy) this.d.tell?.({ kind: 'sdk_line', text: rule, stopped: true })
        this.hold(rule)
        this.due = this.d.now() + 60
        return
      }
      if (this.pendingStops) return
      const kit: KitWay = prepareMainKit(options, trust, {
        home,
        env,
        byPath: this.kitByPath,
        audit: this.d.audit,
      })
      this.trustLater = trust && !trust.ok && trust.held ? () => trustMainFolder(sources, folder, 0) : undefined
      // Bind status and cleanup to this child. Closing a query alone can leave its bridge running.
      const own = typeof options.settings === 'string' ? options.settings : undefined
      this.asked.prepare(bridgeHome, cfg.agentDir, options.settingSources ?? [], options.permissionMode, own)
      let started: SdkQuery | undefined
      Object.assign(
        options,
        this.asked.callbacks(() => started !== undefined && started === this.child),
      )
      const fewer = loadEnv({ ...env, TALOS_APP_HOME: bridgeHome }).fewerRequests
      Object.assign(
        options,
        withReplyHold(options, this.asked.asks, () => started !== undefined && started === this.child),
      )
      options = withCronWatch(options, this.crons, () => started !== undefined && started === this.child)
      this.last.watch(options, fewer?.last === true, () => {
        if (started !== this.child || !this.nothingWaits() || this.crons.hasCrons) return false
        const tasks = this.agents?.backgroundState().live !== false
        if (stopHookHasWork({ agentDir: cfg.agentDir, env: options.env ?? {}, given: own, tasks })) return false
        return writeNoTasks(bridgeHome, this.state.sessionId, Math.floor(this.d.wallMs()))
      })
      this.remote.prepare(options)
      const input = claudeInput(bridgeHome, options, () => started)
      options.spawnClaudeCodeProcess = mainSpawn({
        active: () => !this.halted && this.input === input,
        audit: this.d.audit,
        report: (text) => this.d.tell?.({ kind: 'sdk_line', text }),
        working: () => this.busy || this.state.phase !== 'running' || !!this.agents?.backgroundState().live,
        processFile: this.processFile,
        spawned: (child) => {
          this.diag = child
        },
        adopt: (proc) => {
          this.process = proc
        },
        recorded: (pid) => {
          this.state.panePid = pid
          this.asked.setChild(pid)
          this.writeLive()
        },
      })
      const say = (text: string) => this.d.tell?.({ kind: 'sdk_line', text })
      this.addedMcp = new AddedMcpSync({ home: bridgeHome, clock: realClock, audit: this.d.audit, say })
      this.addedMcp.started(options.mcpServers)
      const marker = this.marker.open(bridgeHome)
      if (marker?.stopped) this.marker.clear() // the owner had stopped that turn: nothing goes on with it
      const cut = marker?.session === id && !marker.stopped && cutMarkerFresh(marker.at, this.d.wallMs())
      if (cut) this.chain.restore(marker.times)
      const turnBegan = typeof marker?.began === 'number' ? marker.began : undefined
      this.assistantUuid = undefined
      this.inUse.start(cfg.args)
      this.trace = mainTraceStore({ home: bridgeHome, now: this.d.wallMs, audit: this.d.audit })
      this.live = new LiveReply({ home: bridgeHome, audit: this.d.audit, changed: this.bridge.replyChanged })
      this.queueAge = new MainQueueAge(bridgeHome)
      this.watch = new MainStreamWatch()
      this.owed = this.queueAge.hasUnread()
      this.toldToRead = false
      this.debt.begin(bridgeHome)
      this.startedWallMs = this.d.wallMs()
      stage = 'SDK initialization'
      if (this.seen) resumeEnv = env
      this.diag = undefined
      this.input = input
      const child = withoutCanUseToolShadowedWarning(() => this.queryFn({ prompt: input.iterable, options }))
      this.permissionLife = new AbortController()
      started = child
      this.child = child
      this.limitHit = undefined // a rejected event of a child that died before its result is not this child's
      this.ownWaits.begin(bridgeHome)
      this.authTold = false // nor is its sign-in mark, whether the next child comes from start() or a crash restart
      this.env = { ...env, TALOS_APP_HOME: bridgeHome, TALOS_APP_MAIN_RUNTIME: 'sdk' }
      this.mcp.launched(options.pathToClaudeCodeExecutable, options.env ?? {})
      this.mcpSkip.listed(child, leftOut)
      this.started = this.d.now()
      const cancelled = Promise.withResolvers<void>()
      this.cancelInit = cancelled.resolve
      const { clock, ms } = this.initWait
      const since = clock.now()
      const init = bounded(clock, Promise.race([child.initializationResult(), cancelled.promise]), ms)
      this.publish() // still starting, and again while it loads: Health expires run/main-state after 15 s, and the phone would take Main for back
      const loading = beatWhile(clock, 5_000, () => this.publish(), init)
      const info = (await beatWhile(clock, MAIN_LIVE_REFRESH_MS, () => this.writeLive(), loading)) as
        | { account?: unknown; commands?: unknown }
        | undefined
      if (child !== this.child || this.halted || this.pendingStops) return
      const problem = accountProblem(info?.account, { fileToken: !!options.env?.CLAUDE_CODE_OAUTH_TOKEN })
      const report = accountReport(info?.account as Parameters<typeof accountReport>[0], {
        fileToken: !!options.env?.CLAUDE_CODE_OAUTH_TOKEN,
      })
      this.account = { plan_label: report.planLabel, problem_code: problem }
      if (!problem)
        await this.mcpSkip.after({
          q: child,
          clock,
          since,
          options,
          say,
          current: () => child === this.child && !this.halted,
        })
      if (problem) {
        stage = 'Claude sign-in'
        this.d.audit('main_account_refused', { why: problem })
        // no account report (offline, say) is not signed out: the person tries again, and keeps the sign-in they have
        if (problem === 'no account report') this.state.accountUnread = true
        if (problem === 'not signed in' || problem === 'not the claude.ai login')
          this.state.needsYou = { kind: 'dialog', dialog: 'login' }
        throw new Error(accountSentence(problem))
      }
      if (kit && !kitLoaded(info?.commands)) {
        this.d.audit('main_skills_missing', { way: kit })
        if (kit === 'trust') {
          // nothing was sent yet: one more start, with the kit named by its path
          this.kitByPath = true
          if (!(await this.close())) return this.finish('start_failed')
          this.clean = true
          this.due = this.d.now()
          this.state.phase = 'waiting_to_restart'
          this.publish()
          return
        }
      }
      if (settleAfterInit) {
        await this.first.settle(bridgeHome, cfg.agentDir, fresh?.from ?? id, claudeDir, fresh ? 'damaged' : had)
        if (this.halted || this.pendingStops || child !== this.child) return
        this.owed ||= this.queueAge.hasUnread()
      }
      if (fresh) {
        adoptFresh(this.d, bridgeHome, fresh)
        this.fresh = undefined
        this.marker.clear()
      }
      this.first.begin(fewer?.first === true)
      this.state.phase = 'running'
      this.remote.started(child)
      this.newTurnState()
      this.releaseHold()
      void this.shareCommands(child, { commands: info?.commands }) // the list is there before the first turn
      if (launch.limitedConnections) this.state.note = MAIN_CONNECTION_WARNING
      this.publish()
      void this.pump(child, cfg.agentDir, bridgeHome)
      // `cut` was judged when this launch began: the wait for the CLI to load the conversation is not time Main spent away
      const lost = readLostHelpers(bridgeHome, id, this.d.wallMs())
      if (cut || lost) {
        const held = cut && ownerRequestPending(bridgeHome, turnBegan) // an open card holds back the cut turn, never the helpers' names
        const decision = this.chain.decide(this.d.wallMs() / 1000, !!held && !lost)
        if (decision.refusal) {
          this.marker.clear()
          this.d.audit('main_continuation_refused', { why: decision.refusal })
        } else {
          this.d.audit('main_continuation', { count: String(decision.count) })
          const goOn = !!cut && !held
          if (goOn) {
            if (marker?.reader) this.bridge.mainSession = marker.reader // what the cut turn had read stays its own
            this.owed = this.queueAge?.hasUnseen() ?? false
            this.debt.goesOn(turnBegan)
            this.marker.goesOn(turnBegan)
          }
          if (this.send(restartWords(goOn, lost, this.owed), undefined, this.owed)) {
            this.toldToRead = goOn && this.owed
            dropHelpersNote(bridgeHome)
          }
        }
      }
    } catch (error) {
      if (this.pendingStops || this.halted) return
      this.releaseHold()
      // read before the child is closed: its exit then is ours, not why the start failed
      const failure =
        stage === 'SDK initialization'
          ? startFailureFields(error, this.diag, { home: this.env?.TALOS_APP_HOME ?? this.home })
          : undefined
      const recovery = this.d.macSdk?.recovery?.() === true
      const stderr = stage === 'SDK initialization' ? this.diag?.stderrTail() : undefined
      const { retry, broken, note, missing } = startFailure(error, stage, stderr ?? '', recovery)
      if (retry && !this.fresh && !('error' in cfg) && cfg.autoRestart) {
        if (!(await this.close())) return this.finish('start_failed')
        const now = this.d.now()
        this.d.audit('main_sdk_init_failed', failure)
        const exhausted = !this.loop.mayRestart(now) || (recovery && this.attempt + 1 >= MAIN_RESTART.backoff_s.length)
        if (exhausted) {
          if (recovery && (this.pendingStops || this.halted)) return
          if (broken && resumeEnv) this.fresh = freshStart(this.d, cfg, resumeEnv, missing)
          if (!this.fresh) return this.finish(recovery ? 'start_failed' : 'crash_loop')
        }
        this.clean = false
        this.due = this.fresh ? now : now + backoffDelay(++this.attempt, this.d.random())
        this.state.phase = 'waiting_to_restart'
        this.publish()
        return
      }
      if (missing && !recovery) this.missingFor = this.state.sessionId
      this.state.note = note
      this.state.stage = stage
      const problem = stage === 'Claude sign-in' ? this.account?.problem_code : null
      const signIn = problem === 'not signed in'
      this.d.audit('main_sdk_start_refused', { stage })
      if (recovery && !problem) return this.finish('start_failed')
      this.d.tell?.({ kind: 'sdk_line', text: note, stopped: true, ...(signIn ? { signIn: true as const } : {}) })
      const wakeHome = this.env?.TALOS_APP_HOME ?? this.home
      await this.finish('start_failed')
      if (this.state.phase === 'stopped') this.refusal = { home: wakeHome, wake: mainWake(wakeHome) }
    } finally {
      this.cancelInit = undefined
      if (launchClaim && !this.process) removeFile(launchClaim)
    }
  }
  /** The start waits for the Mac app: one status with its words, one audit line per reason, and the next try a few seconds on. */
  private hold(why: string) {
    this.due = this.d.now() + MAIN_HOLD_RETRY_S
    this.d.appAway?.(why === APP_AWAY) // an app that is not there is told to the owner; a hold the app itself gave is not that
    if (why === this.heldWhy) return
    this.heldWhy = why
    this.state.note = why
    this.d.audit('main_sdk_hold', { why })
    this.publish()
  }
  private releaseHold() {
    if (this.heldWhy) this.d.appAway?.(false)
    this.heldWhy = ''
    delete this.state.note
  }
  /** No child runs and a later tick starts one: the start waits for the Mac app, or for another process to let go. */
  startsLater() {
    if (this.child) return false // `heldWhy` stays set until the child runs, and this one may have read the old login
    if (this.state.phase === 'starting') return this.heldWhy !== ''
    return this.state.phase === 'blocked' && !this.blockedStop && this.due <= this.recheckUntil
  }
  private newTurnState() {
    this.epoch = randomUUID()
    this.putInventory()
    this.writeLive()
    this.bridge.mainChanged()
  }
  /** Says the SDK child is up (pid and wall time). Written when it starts and again every MAIN_LIVE_REFRESH_MS from tick, turn or none. */
  private writeLive() {
    if (!this.process || !this.liveFile) return
    const { pid } = this.process
    this.stamp.write(this.liveFile, (at) => {
      this.liveAt = at
      return {
        pid,
        at,
        session: this.state.sessionId ?? undefined,
        ...(this.bridge.up ? { rewind: true } : {}),
        ...(this.state.phase === 'running' ? { epoch: this.epoch, busy: this.busy } : {}),
        ...(this.crons.timers ? { timers: this.crons.timers } : {}),
        ...this.agents?.liveFields(), // the tasks that run, and the commands we moved (main-agents-host.ts)
        ...this.inUse.live(),
      }
    })
  }
  /**
   * The owner's turn runs, and no message waits, was queued behind it or is on its way: it may end at its last reply. Nor did it take in a
   * second message: one reply confirms all that was read in its thread, so nobody would notice that the second had no answer yet.
   */
  private nothingWaits() {
    if (this.steerMove.tookOne) return false
    if (!this.busy || !this.foreground || this.halted || this.owed || this.queuedPointer) return false
    return this.queueAge?.isEmpty() === true && !this.debt.freshWake(this.env?.TALOS_APP_HOME ?? this.home)
  }
  /** Starts the turn a waiting message is owed: with the fixed line, or with the message itself. */
  private sendOwed(text: string, uuid?: string) {
    this.owed = false
    return this.send(text, uuid, true)
  }
  /** `reads`: the turn is started for what waits in the inbox. */
  private send(text: string, uuid?: string, reads = text === MAIN_POINTER) {
    if (!this.input) return false
    this.marker.mark()
    if (!this.busy) this.debt.turnStarts(reads)
    const message = userText(text, uuid)
    if (this.input.push(message)) {
      this.busy = true
      this.foreground = true
      this.sentUuid = message.uuid
      this.newTurnState()
      this.assistantUuid = undefined
      this.watch.begin(this.d.now())
      return true
    }
    this.marker.clear()
    return false
  }
  private async pump(child: SdkQuery, agentDir: string, bridgeHome: string) {
    const { usage, context, turnUsage } = mainRecorders(bridgeHome, this.d, this.permissionLife.signal)
    let error: unknown
    const finishedResults = new Set<string>()
    try {
      for await (const msg of child) {
        if (this.child !== child) return
        if (msg.type === 'result' && typeof msg.uuid === 'string' && msg.uuid) {
          if (finishedResults.has(msg.uuid)) continue
          finishedResults.add(msg.uuid)
        }
        if (msg.type === 'result') this.agents?.turnResult() // an empty one too: it ends a turn the child opened
        if (emptyTaskNotification(msg)) continue
        this.reply.offer(msg) // a typed command's own answer goes to the thread through its answer, not as a turn's result
        usage.onMessage('main', this.state.sessionId ?? '', msg, child)
        context.onMessage('main', this.state.sessionId ?? '', msg) // Main's context meter (sdk-thread/context-meter.ts)
        context.syncWindow('main', this.state.sessionId ?? '', msg, child) // its window is the session's own, as /context says it (#1533)
        const rootOutput = (msg.type === 'assistant' || msg.type === 'stream_event') && msg.parent_tool_use_id === null
        if (!this.busy && rootOutput) {
          this.debt.turnStarts()
          this.busy = true
          this.foreground = false
          this.newTurnState()
          this.assistantUuid = undefined
          this.watch.begin(this.d.now())
          this.marker.mark()
        } else if (this.busy) this.marker.refresh()
        if (
          msg.type === 'system' &&
          msg.subtype === 'init' &&
          isSessionId(msg.session_id) &&
          msg.session_id !== this.state.sessionId
        ) {
          const cfg = this.d.config()
          if (!('error' in cfg) && cfg.agentDir === agentDir && cfg.session.id === this.state.sessionId) {
            this.d.saveSessionId(msg.session_id)
            keepMainReset(this.env?.TALOS_APP_HOME ?? this.home, undefined)
            this.d.audit('session_followed', { from: this.state.sessionId ?? '', to: msg.session_id })
            followMainMode(this.env?.TALOS_APP_HOME ?? this.home, this.state.sessionId ?? '', msg.session_id, {
              tell: this.d.tell,
              audit: this.d.audit,
            })
            this.state.sessionId = msg.session_id
            this.writeLive()
            if (this.busy) this.marker.mark()
            this.seen = false
            this.publish()
          }
        }
        if (msg.type === 'system' && msg.subtype === 'init') {
          noteInit(this.env?.TALOS_APP_HOME ?? this.home, 'main', msg)
          this.inUse.init((msg as { model?: unknown }).model)
          void this.mcpList.publish(child)
        }
        this.mcp.onMessage(child, msg)
        this.remote.message(msg)
        if (this.asked.asks.noting(() => this.agents?.message(msg, child))) this.writeLive() // the live file says whether a background task runs
        this.steerMove.message(msg, child)
        this.last.message(msg)
        this.limitHit = limitFromEvent(msg) ?? this.limitHit
        this.lastLimit = rememberLimit(this.lastLimit, msg, this.d.wallMs())
        if (msg.type === 'system' && (msg.subtype === 'init' || msg.subtype === 'commands_changed'))
          void this.shareCommands(child, msg) // the `/` list of the app's picker (session/sdk-main-inventory.ts)
        if (msg.type === 'system' && (msg.subtype === 'init' || msg.subtype === 'status'))
          this.asked.reported(msg, !this.permission.pending && ((text) => this.d.tell?.({ kind: 'sdk_line', text })))
        if (msg.type === 'assistant' && rootOutput) this.assistantUuid = msg.uuid
        if (tellAuthExpired(this.d, msg)) this.authTold = true
        this.asked.asks.noteStep(msg) // first: how a call was answered elsewhere goes on its line in the trace
        this.trace?.append('main', msg)
        this.live?.onMessage(msg, this.input?.nextMessage)
        // a background notification's result is not the end of the foreground turn: its cards, busy mark and turn file stay
        const background =
          msg.type === 'result' &&
          this.busy &&
          this.foreground &&
          (msg as { origin?: { kind?: string } }).origin?.kind === 'task-notification' &&
          !(this.sentUuid !== undefined && echoedUuids(msg).includes(this.sentUuid))
        const apiChanged = this.watch.api(msg, this.d.wallMs(), background)
        this.reach.noteOutput(this.watch, this.d.audit)
        if (this.ownWaits.message(msg) || apiChanged) this.publish()
        if (msg.parent_tool_use_id == null && this.watch.event(msg, this.d.now(), this.d.wallMs())) this.stuck(false)
        if (!this.seen && (msg.type === 'assistant' || msg.type === 'result')) {
          this.seen = true
          if (this.state.sessionId) this.d.markConversationSeen?.(this.state.sessionId)
        }
        if (msg.type === 'result') {
          void turnUsage('main', msg, null) // the result carries its duration
          if (!background) this.asked.asks.withdrawTurn(this.debt.ownerStopped) // the turn's cards go; a living helper's stays, unless he stopped
          if (!background) this.agents?.turnEnded(this.debt.ownerStopped) // and a foreground subagent cannot outlive it
          const home = this.env?.TALOS_APP_HOME ?? this.home
          const limit = resultLimit(msg, this.limitHit, this.lastLimit, this.d.wallMs(), home)
          const end = background ? msg : this.asked.asks.result(this.last.result(msg))
          const line = mainResultLine(
            end,
            limit,
            !background && this.authTold, // a background result neither uses nor clears the foreground turn's mark
          )
          const said = this.ownWaits.saidAlready(line, limit, (ms) => this.queueAge?.ownerSince(ms) ?? true)
          if (this.ownWaits.ended(line, limit)) this.publish()
          if (!background) this.limitHit = undefined // the foreground turn's own result may still need it
          if (!background) this.authTold = false
          if (line && !said)
            tellStopLine(this.d, line, home, this.state.sessionId, background ? undefined : this.assistantUuid, msg)
          if (background) {
            // a notification turn that took the queued pointer answered it: the foreground turn's own result must not wait for it
            if (this.queuedPointer && echoedUuids(msg).includes(this.queuedPointer)) this.queuedPointer = undefined
            continue
          }
          void this.first.ended()
          this.busy = this.debt.stopEnded(!!this.queuedPointer && !echoedUuids(msg).includes(this.queuedPointer))
          this.foreground = this.busy
          this.sentUuid = this.busy ? this.queuedPointer : undefined
          this.newTurnState()
          this.queuedPointer = undefined
          if (this.busy) {
            this.assistantUuid = undefined
            this.watch.begin(this.d.now())
            this.marker.mark()
            continue
          }
          this.marker.clear()
          this.drained?.()
          this.drained = undefined
          if (this.toldToRead) this.owed = this.queueAge?.hasUnclaimed() === true
          this.toldToRead = false
          if (this.steerMove.leftUnread(this.queueAge)) this.owed = true // before the gate, which then stays quiet
          this.debt.end(end, !!line)
          if (this.owed && !this.halted) {
            this.owed = false
            this.send(MAIN_POINTER)
          }
        }
      }
    } catch (e) {
      error = e
    }
    if (this.child !== child || this.halted) return
    if (error) this.trace?.error('main', 'Main’s connection to Claude ended.')
    if (this.busy) this.marker.mark()
    this.state.phase = 'cleaning_up'
    if (!(await this.close())) return this.finish('start_failed')
    if (this.state.phase !== 'cleaning_up' || this.halted) return
    const cfg = this.d.config()
    if ('error' in cfg || !cfg.autoRestart) return this.finish('crashed_no_auto_restart')
    const now = this.d.now()
    this.clean = exitOf(error).code === 0
    if (this.clean) {
      this.cleanExits = this.cleanExits.filter((t) => now - t < 3600)
      this.cleanExits.push(now)
      if (this.cleanExits.length > MAIN_RESTART.clean_exits_per_hour) return this.finish('clean_exit_loop')
      this.attempt = this.d.macSdk?.recovery?.() ? nextAttempt(this.attempt, this.started, now) : -1
    } else {
      if (!this.loop.mayRestart(now)) return this.finish('crash_loop')
      this.attempt = nextAttempt(this.attempt, this.started, now)
    }
    this.due = now + backoffDelay(this.attempt, this.d.random())
    this.state.phase = 'waiting_to_restart'
    this.publish()
  }
  private stuck(value: boolean) {
    if (value && !this.state.needsYou) {
      this.state.needsYou = { kind: 'stuck' }
      this.d.tell?.({ kind: 'needs_you', needs: this.state.needsYou })
      this.publish()
    } else if (!value && this.state.needsYou?.kind === 'stuck') {
      delete this.state.needsYou
      this.publish()
    }
  }
  async tick() {
    if (this.halted) return
    const open = this.busy && !!this.child && this.state.phase === 'running'
    this.reach.check(
      this.d,
      this.watch,
      { outstanding: open, busy: () => this.busy, env: this.env },
      () => this.watch,
      () => this.publish(),
    )
    // Health expires run/main-state after 15 s, and the Mac reads a stuck's stamp: republish while signed out, down or stuck (#1786), or not started yet
    const { phase } = this.state
    const starts = phase === 'starting' || phase === 'waiting_to_restart'
    const hold = starts || this.signedOut() || this.watch.apiDown || this.state.needsYou?.kind === 'stuck'
    if (republishDue(this.d, this.ownWaits, hold, this.publishedAt)) this.publish()
    if (this.process && this.d.wallMs() - this.liveAt >= MAIN_LIVE_REFRESH_MS) this.writeLive()
    if (this.heldWhy && this.state.phase === 'starting' && this.d.now() >= this.due) await this.launch()
    if (this.state.phase === 'blocked' && this.blockedStop) {
      const reason = this.blockedStop
      if (await this.close()) await this.finish(reason)
      return
    }
    if (this.state.phase === 'blocked' && this.d.now() >= this.due && this.due <= this.recheckUntil) {
      await this.launch()
      return
    }
    if (this.state.phase === 'waiting_to_restart' && this.d.now() >= this.due) {
      if (!this.clean && !this.fresh) this.loop.recordRestart(this.d.now())
      this.state.restarts = [...this.state.restarts, new Date(this.d.wallMs()).toISOString()].slice(-10)
      this.d.audit('main_sdk_restart', { session: this.state.sessionId ?? '' })
      await this.launch()
    }
    if (
      this.state.phase === 'stopped' &&
      this.state.stopReason === 'start_failed' &&
      this.refusal &&
      !this.missingFor
    ) {
      // the owner wrote after the refusal: try once more (a refusal again waits for the next message)
      const wake = mainWake(this.refusal.home)
      if (wake && wake !== this.refusal.wake) {
        this.d.audit('main_sdk_retry_on_message')
        await this.start()
      }
      return
    }
    if (this.state.phase !== 'running') return
    await this.trustAgain()
    // the app reads the marker as "a turn is running" (MAIN_TURN_FILE): a long quiet tool call must not let it age out
    if (this.busy) this.marker.refresh()
    // while the bridge is asked for a first message a newer wake stays untaken: it is one more message, for the next look
    if (!this.first.asking && this.debt.freshWake(this.env?.TALOS_APP_HOME ?? this.home, true)) {
      this.owed = true
      this.toldToRead = false
    }
    if (this.owed && !this.toldToRead && !this.queuedPointer && !this.first.asking) {
      if (!this.busy) {
        // while Claude surely can't answer, the message stays unread: the owner can still change it or take it back
        const cannot = this.ownWaits.waiting(this.d.signInNeed?.status(false).claudeSignInNeeded)
        if (cannot || !this.first.open()) this.sendOwed(MAIN_POINTER)
      } else if (!this.last.ending) {
        const pointer = userText(MAIN_POINTER)
        if (this.input?.push(pointer)) {
          this.queuedPointer = pointer.uuid
          this.owed = false
          this.steerMove.plan()
        }
      }
    }
    const home = this.env?.TALOS_APP_HOME ?? this.home
    const active = this.child
    if (active && this.savedAt && this.env && existsSync(rewindFile(home))) {
      let closed = false
      let gone = false
      await takeMainRewind(home, this.d, {
        ...this.savedAt,
        baseHome: this.home,
        session: this.state.sessionId,
        env: this.env,
        current: (epoch) => this.epoch === epoch && !this.halted && !this.pendingStops && this.bridge.up,
        reminder: () => this.crons.hasCrons,
        idle: () =>
          active === this.child &&
          this.restIdle() &&
          !this.queuedPointer &&
          !this.first.asking &&
          !this.agents?.backgroundState().live &&
          !this.asked.asks.pending().length &&
          !this.answeringCommand &&
          !this.permission.pending,
        close: async () => {
          closed = true
          this.state.phase = 'cleaning_up'
          gone = await this.close(DEFAULT_BOUNDS.graceMs)
          return gone
        },
      }).catch(() => this.d.audit('main_rewind_failed'))
      if (closed) return gone ? this.start() : this.finish('model_changed')
      if (active !== this.child) return
    }
    if (this.agents?.tick(this.busy)) this.writeLive() // a moved command began or ended
    this.debt.quiet(this.turnIdle())
    if (active)
      void takeMainControl(
        home,
        this.d.wallMs,
        () =>
          this.child === active && !this.halted && this.state.phase === 'running'
            ? {
                epoch: this.epoch,
                busy: this.busy,
                session: this.state.sessionId ?? undefined,
                ...this.agents?.controlState(),
              }
            : undefined,
        () => this.steerMove.stopping(() => this.debt.interrupted(this.busy, () => active.interrupt())),
        (text) => this.send(text),
        async (id) => (await this.agents?.stop(active, id)) === true,
        undefined,
        () => this.agents?.backgroundState() ?? { live: false, unlisted: false },
        async () => (await this.asked.stop(() => this.agents?.stopAll(active))) ?? { stopped: 0, failed: 0 },
        async () => (await this.agents?.stopMoved(active)) ?? { stopped: 0, failed: 0 },
      ).catch(() => this.d.audit('main_turn_control_failed'))
    if (active && this.state.phase === 'running') this.mcp.tick(active)
    if (active && !this.answeringCommand) {
      this.answeringCommand = true
      void takeMainCommand(
        home,
        this.d.wallMs,
        () => (this.child === active && !this.halted && this.state.phase === 'running' ? this.epoch : undefined),
        (text, at) => this.answerCommand(active, text, at),
      )
        .catch(() => this.d.audit('main_command_failed'))
        .finally(() => {
          this.answeringCommand = false
        })
    }
    const cfg = this.d.config()
    if (!('error' in cfg) && this.restIdle() && lastFlagValue(cfg.args, '--model') !== this.inUse.model()) {
      this.d.audit('main_sdk_model_changed')
      this.state.phase = 'cleaning_up'
      await this.finish('model_changed')
      return
    }
    this.stuck(this.watch.stalled(this.busy, this.d.now(), this.d.wallMs(), this.queueAge?.oldest()))
    if (this.watch.apiNoticeDue(this.d.wallMs())) this.d.tell?.({ kind: 'sdk_line', text: API_UNREACHABLE_LINE })
    const child = this.child
    if (child && this.state.sessionId)
      this.permission.tick(child, home, this.startedWallMs, this.d.wallMs(), () => this.state.sessionId ?? '', {
        closed: this.permissionLife.signal,
        asks: this.asked,
        tell: this.d.tell,
        current: () => this.child,
        audit: this.d.audit,
      })
    if (this.child) this.mcpList.tick(this.child)
    if (this.state.phase === 'running') this.addedMcp?.tickFor(child, () => child === this.child && !this.halted)
    const status = this.d.readBridgeStatus?.(this.env?.TALOS_APP_HOME)
    const stamp = Date.parse(status?.updated_at ?? '')
    const live =
      !!this.process &&
      status?.mode === 'live' &&
      status.relay?.connected === true &&
      stamp >= this.startedWallMs &&
      this.d.wallMs() - stamp < MAIN_RESTART.bridge_status_max_age_s * 1000 &&
      (this.bridge.runs(status.pid) || this.d.identity.processGroup(status.pid) === this.process.pid)
    if (live !== this.state.bridgeLive) {
      this.state.bridgeLive = live
      this.publish()
    }
  }
  /** Writes the command list this run's session has for the bridge to send on; a newer list is never overwritten by an older one still being fetched. */
  private async shareCommands(q: SdkQuery, msg: Parameters<typeof commandsOfMessage>[1]) {
    const seq = ++this.commandsSeq
    await shareMainCommands(q, msg, {
      current: () => this.child === q && this.commandsSeq === seq,
      wallMs: () => this.d.wallMs(),
      keep: (inv) => this.putInventory(inv),
      shared: () => this.inventory !== undefined,
      audit: (event) => this.d.audit(event),
    })
  }
  private putInventory(next = this.inventory) {
    this.inventory = next
    if (next && !writeMainInventory(this.env?.TALOS_APP_HOME ?? this.home, this.epoch, next))
      this.d.audit('main_commands_share_failed')
  }
  /** A typed command for Main (main-sdk-command.ts), with this query as the seat. */
  private answerCommand(active: SdkQuery, text: string, at: number) {
    return answerMainCommand(
      {
        state: () =>
          this.child === active && !this.halted && this.state.phase === 'running'
            ? this.busy
              ? 'running'
              : 'idle'
            : 'off',
        send: (line) => {
          this.last.doubt(line)
          return this.send(line)
        },
        reply: this.reply,
        settings: this.d.saveFlag ? mainSettings(active, this.d, this.inUse) : undefined,
        home: () => this.env?.TALOS_APP_HOME ?? this.home,
        mcp: this.mcp,
        mcpList: this.mcpList,
        skip: this.mcpSkip,
        remote: this.remote,
        ...(this.contextFile ? { fit: (u) => fitContext(this.contextFile as string, u) } : {}),
      },
      active,
      text,
      at,
    )
  }
  private close(graceMs = 0) {
    this.bridge.endSession()
    this.agents?.exited()
    this.queueAge?.close()
    this.queueAge = undefined
    this.trace?.close()
    this.trace = undefined
    this.live?.end()
    this.live = undefined
    const q = this.child
    this.permissionLife.abort()
    this.child = null
    this.inventory = undefined // the next child says its own: a plugin may be gone by then (#2030)
    this.mcp.end()
    this.remote.ended()
    this.asked.asks.withdrawAll()
    this.asked.clear()
    this.input?.end()
    this.input = null
    q?.close()
    this.queuedPointer = undefined
    this.busy = false
    this.foreground = false
    this.env = null
    this.state.bridgeLive = false
    const proc = this.process
    if (proc && !this.reapInFlight) {
      this.reapInFlight = true
      this.reaping = this.reap(proc.pid, proc.start, DEFAULT_BOUNDS, { identity: this.d.identity }, graceMs).then(
        (result) => {
          this.reapInFlight = false
          if (result !== 'alive') {
            removeFile(this.processFile)
            this.process = null
            this.state.panePid = null
            // only now: the app reads the file as "the child is running", so it goes after the child has
            if (this.liveFile) removeFile(this.liveFile)
            this.agents?.remove()
          }
          return result !== 'alive'
        },
      )
    }
    return this.reaping
  }
  private async finish(reason: EndReason): Promise<void> {
    const gone = await this.close(reason === 'user' || reason === 'model_changed' ? DEFAULT_BOUNDS.graceMs : 0)
    if (!gone) {
      if (!this.blockedStop) {
        this.d.audit('main_sdk_group_still_running')
        this.d.tell?.({ kind: 'needs_you', needs: { kind: 'start_stalled' } })
      }
      this.blockedStop = reason
      this.state.phase = 'blocked'
      this.state.needsYou = { kind: 'start_stalled' }
      this.publish()
      return
    }
    if (this.blockedStop) delete this.state.needsYou
    this.blockedStop = undefined
    if (reason === 'model_changed') return this.start()
    this.state.phase = 'stopped'
    this.state.stopReason = reason
    if (this.fresh) this.state.sessionId = this.fresh.from
    this.fresh = undefined
    if (FALLBACK_REASONS.has(reason) && this.d.macSdk?.recovery?.()) {
      if (this.state.stage !== 'Claude sign-in' && !this.pendingStops && !this.halted) {
        this.state.sdkRecoveryFailed = true
        this.d.tell?.({ kind: 'sdk_line', text: START_AGAIN, stopped: true })
        this.refusal = { home: this.home, wake: mainWake(this.home) } // no pane answers: the owner's next message tries a failed start again
      }
      return this.publish()
    }
    delete this.state.sdkRecoveryFailed
    this.publish()
    const appSpeaks = await this.spoke.expect(this.d, this.env?.TALOS_APP_HOME ?? this.home, reason, this.state)
    if (reason !== 'user' && !appSpeaks && !(reason === 'start_failed' && this.state.note))
      this.d.tell?.({ kind: 'stopped', reason })
  }
  /** `byOwner`: the owner's own Stop my agent, so the turn it ends is stopped as with Stop in the chat. */
  async stop(opts: { quiet?: boolean; byOwner?: boolean } = {}) {
    this.cancelInit?.()
    if (opts.byOwner) this.debt.interrupted(this.busy, () => {})
    this.marker.clear()
    if (!opts.quiet) dropHelpersNote(this.env?.TALOS_APP_HOME ?? this.home)
    this.owed = false
    this.releaseHold()
    delete this.state.needsYou
    delete this.state.blockers
    this.recheckUntil = 0
    this.state.phase = 'stopping'
    await this.finish('user')
    if (!opts.quiet) this.d.tell?.({ kind: 'stopped', reason: 'user' })
  }
}
