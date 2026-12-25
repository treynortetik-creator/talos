// A fake WorkerPort for the thread-session lifecycle (apps/bridge/src/worker-lifecycle/): fake panes that can say what the
// real ones say (a dialog, a prompt, an empty or a half-typed input box, a quiet or a busy screen, an exit), a fake clock that moves
// the wall, the monotonic and the boot time together or the wall alone (a machine waking from sleep), and a record of everything the
// lifecycle sent out (audit lines, posts, plans, reaps, pane calls). Nothing real runs: no tmux, no process, no network.
import type {
  PtyExit,
  PtyLaunch,
  PtySendResult,
  WorkerHost,
  WorkerPlan,
  WorkerPlanRequest,
  WorkerPort,
  WorkerPostOutcome,
  WorkerProc,
  WorkerStartRefusal,
  WorkerThread,
} from '@talos-app/protocol'
import type { FakeClock } from './clock.ts'

const ESC = '\u001b'
/** `ESC [ ... <final>` (a colour or any other CSI sequence) removed, as the lifecycle's own reader does. */
export function plainRow(row: string): string {
  let out = ''
  for (let i = 0; i < row.length; i++) {
    if (row[i] === ESC) {
      if (row[i + 1] === '[') {
        i += 2
        while (i < row.length && !(row.charCodeAt(i) >= 0x40 && row.charCodeAt(i) <= 0x7e)) i++
      } else i++
    } else out += row[i]
  }
  return out
}

/** One fake pane. Set `screen`, `box`, `status`, `output` or `clients` to what the real pane would show; call `exit()` to end it. */
export class FakeWorkerHost implements WorkerHost {
  launches: PtyLaunch[] = []
  signals: string[] = []
  pid = 0
  running = false
  private exitCb: ((e: PtyExit) => void) | null = null
  /** The thread this pane is for and where its calls are recorded (set by the port when the lifecycle asks for it). */
  thread = ''
  trace: (e: unknown[]) => void = () => {}
  constructor(private readonly nextPid: () => number) {}
  async start(l: PtyLaunch) {
    this.trace(['host', this.thread, 'start', l])
    this.launches.push(l)
    this.pid = this.nextPid()
    this.running = true
    return this.pid
  }
  async probe(): ReturnType<WorkerHost['probe']> {
    return this.running ? { kind: 'running' as const, pid: this.pid } : { kind: 'gone' as const }
  }
  async attachIfRunning() {
    return this.running ? this.pid : null
  }
  signal(sig: NodeJS.Signals) {
    this.trace(['host', this.thread, 'signal', sig, this.running])
    if (!this.running) return false
    this.signals.push(sig)
    return true
  }
  async close() {
    this.trace(['host', this.thread, 'close'])
  }
  detach() {
    this.trace(['host', this.thread, 'detach'])
  }
  childPid() {
    return this.running ? this.pid : null
  }
  // the pane the pointer is typed into: an input box, empty (its dim placeholder) or holding what was typed
  box = ''
  submitted: string[] = []
  clients: number[] | null = []
  async clientActivities() {
    return this.clients
  }
  mode: boolean | null = false
  async inCopyMode() {
    return this.mode
  }
  /** A whole screen in place of the input box (a dialog, a prompt): plain rows, and the coloured ones when given. */
  screen: string[] | null = null
  screenEscaped: string[] | null = null
  async visibleRowsEscaped() {
    if (this.screen) return this.screenEscaped ?? this.screen
    const rule = '─'.repeat(40)
    const rows = [this.history, rule, this.box ? `❯ ${this.box}` : `❯ ${ESC}[2mTry "x"${ESC}[0m`, rule]
    return this.status ? [...rows, this.status] : rows
  }
  /** What the conversation shows above the box, and the status line under it. */
  history = 'history'
  status = ''
  /** When the pane last drew anything (wall ms; null: tmux did not say). Long ago by default: quiet. */
  output: number | null = 0
  async lastOutputAt() {
    return this.output
  }
  async visibleRows() {
    if (this.screen) return this.screen
    return (await this.visibleRowsEscaped()).map(plainRow)
  }
  async sendText(t: string): Promise<PtySendResult> {
    this.trace(['host', this.thread, 'text', t])
    this.box += t
    return 'sent'
  }
  lastKeyRefusal?: () => { why: string; row?: string } | null
  async sendEnterKey() {
    this.trace(['host', this.thread, 'enter'])
    this.submitted.push(this.box)
    this.box = ''
    return 'sent' as const
  }
  dialogKeys: string[] = []
  async sendDialogKey(k: string) {
    this.trace(['host', this.thread, 'key', k])
    this.dialogKeys.push(k)
    return 'sent' as const
  }
  async sendBackspaces() {
    this.trace(['host', this.thread, 'backspaces'])
    this.box = ''
    return 'sent' as const
  }
  onExit(cb: (e: PtyExit) => void) {
    this.exitCb = cb
  }
  /** The agent exits (by itself, or after a signal). */
  exit(code: number | null = 0, signal: number | null = null) {
    this.running = false
    this.exitCb?.({ pid: this.pid, code, signal, hostLost: false, lastRows: [] })
  }
}

/** The one thread most scenarios use. Its folder is not under /home: on a Mac each look at a path there asks the automounter, about 13 ms. */
export const FAKE_THREAD: WorkerThread = {
  id: 'trip',
  cwd: '/nohome/alex/trip',
  model: 'inherit',
  effort: null,
  parentCwd: null,
}

export type FakeWorkerPortOptions = {
  /** The Talos home the shared files live under (a temp folder the test made). */
  home: string
  /** The dedicated threads (a list, or what config.json says now: null when it cannot be read). */
  threads?: WorkerThread[] | (() => WorkerThread[] | null)
  /** Another supervisor's panes on the same home: the hosts by thread id. */
  hosts?: Map<string, FakeWorkerHost>
  /** The login environment; the default is one that is read once, at the first look, and stays. */
  loginEnv?: WorkerPort['launch']['loginEnv']
  saved?: (id: string) => boolean
  plan?: (p: WorkerPlanRequest) => WorkerPlan
  maxLive?: () => number | null
  realFolder?: (cwd: string) => string | null
  agentDir?: string
  mainNarrowed?: () => string | null
  parentFolderProblem?: (parentCwd: string) => string | null
  preflight?: (threadId: string, baseEnv: Record<string, string>) => WorkerStartRefusal | null
  mainSignedIn?: () => boolean
  /** A post's outcome (none: sent). */
  postOutcome?: () => WorkerPostOutcome
  updates?: {
    on?: () => boolean | null
    governor?: () => string | null
    /** null: config.json cannot be read (the supervisor's defaultThread() returns null) */
    defaultThread?: string | null
    release?: () => string | null
  }
  /** Where a session's transcript is (none: not found). */
  transcript?: (cwd: string, sessionId: string) => string | null
  /** The conversation the pane with this pid runs now (none: the port cannot tell). */
  liveSessionId?: (pid: number) => Promise<string | null>
  /** False once the host may not run any more (its lock was taken). */
  mayRun?: () => boolean
  /** The process table the background-work look reads (none: an empty one). */
  procTable?: () => WorkerProc[] | null
  /** The reap of what a cut session left running throws. */
  reapFails?: boolean
  /** Is this pid the pane of a launch with this nonce (none: the port offers no proof, so no pane is ever taken and the host is never asked). */
  paneProof?: (pid: number, nonce: string) => boolean
  /** Where everything the lifecycle sends out is also recorded, in order (a golden trace). */
  trace?: (e: unknown[]) => void
  /** The SDK runner beside it (WorkerPort.sdk). */
  sdk?: NonNullable<WorkerPort['sdk']>
}

/**
 * A port on a fake clock. `clock` is what createWorkerLifecycle takes: its wall time can be jumped alone (`jumpWall`), while the
 * monotonic and boot times follow the fake clock only, as a real machine's do.
 */
export function fakeWorkerPort(base: FakeClock, o: FakeWorkerPortOptions) {
  const t0 = base.now()
  let skew = 0
  let pid = 5000
  let ids = 0
  const trace = o.trace ?? (() => {})
  const audit: Array<[string, Record<string, string> | undefined]> = []
  const posts: Array<[string, string]> = []
  /** The `quiet` each line of `posts` was given, in the same order. */
  const quiet: Array<boolean | undefined> = []
  const hosts = o.hosts ?? new Map<string, FakeWorkerHost>()
  const plans: Array<{
    sessionId: string
    resume: boolean
    nonce: string
    resumeTurn: boolean | undefined
    reapsSoFar: number
  }> = []
  const reaps: string[] = []
  const reapFroms: Array<number | undefined> = []
  let planNow = o.plan
  const given = o.threads
  let threadsNow: () => WorkerThread[] | null = typeof given === 'function' ? given : () => given ?? [FAKE_THREAD]
  let procs = o.procTable ?? (() => [])
  let envLoaded = false
  const defaultEnv = { PATH: '/usr/bin', HOME: '/nohome/alex' }
  const loginEnv: WorkerPort['launch']['loginEnv'] = o.loginEnv ?? {
    refreshIfDue: () => {
      envLoaded = true
    },
    current: () => (envLoaded ? defaultEnv : null),
  }
  const ownWall = () => base.now() + skew
  let wallFn = ownWall
  const clock = {
    now: () => wallFn(),
    setTimeout: (fn: () => void, ms: number) => base.setTimeout(fn, ms),
    clearTimeout: (h: unknown) => base.clearTimeout(h),
  }
  const monoS = () => 100 + (base.now() - t0) / 1000
  const bootMs = () => 50_000_000 + (base.now() - t0)
  const port: WorkerPort = {
    panes: {
      hostFor: (id) => {
        const h = hosts.get(id) ?? new FakeWorkerHost(() => ++pid)
        h.thread = id
        h.trace = trace
        hosts.set(id, h)
        return h
      },
      processes: {
        table: () => procs(),
        argv: () => null,
        ...(o.paneProof ? { launchedHere: o.paneProof } : {}),
        bootMs,
        reap: async (nonce, notBeforeMs) => {
          if (o.reapFails) throw new Error('reap failed')
          trace(['reap', nonce, notBeforeMs ?? null])
          reaps.push(nonce)
          reapFroms.push(notBeforeMs)
          return undefined
        },
      },
    },
    config: {
      threads: () => threadsNow(),
      ...(o.maxLive ? { maxLive: o.maxLive } : {}),
      ...(o.agentDir ? { agentDir: () => o.agentDir as string } : {}),
      ...(o.mainNarrowed ? { mainNarrowed: o.mainNarrowed } : {}),
      ...(o.mainSignedIn ? { mainSignedIn: o.mainSignedIn } : {}),
      mainPanePid: () => 42,
      supervisorPid: 7,
      ...(o.updates
        ? {
            restartOnUpdate: o.updates.on ?? (() => true),
            updateGovernor: o.updates.governor ?? (() => 'ok'),
            defaultThread: () => (o.updates?.defaultThread === undefined ? 'general' : o.updates.defaultThread),
            releaseId: o.updates.release ?? (() => 'r1'),
          }
        : {}),
      ...(o.preflight ? { preflight: o.preflight } : {}),
      ...(o.parentFolderProblem ? { parentFolderProblem: o.parentFolderProblem } : {}),
      realFolder: o.realFolder ?? ((c) => c),
    },
    launch: {
      plan: (p) => {
        trace([
          'plan',
          {
            thread: p.thread.id,
            sessionId: p.sessionId,
            resume: p.resume,
            nonce: p.nonce,
            resumeTurn: p.resumeTurn ?? null,
            reapsSoFar: reaps.length,
          },
        ])
        plans.push({
          sessionId: p.sessionId,
          resume: p.resume,
          nonce: p.nonce,
          resumeTurn: p.resumeTurn,
          reapsSoFar: reaps.length,
        })
        return (
          planNow?.(p) ?? {
            launch: {
              session: `t-${p.thread.id}`,
              argv: ['claude'],
              cwd: p.thread.cwd,
              env: { TALOS_APP_WORKER_NONCE: p.nonce },
            },
            settingsJSON: '{}',
            cwd: p.thread.cwd,
          }
        )
      },
      loginEnv,
      sessionSaved: (_cwd, id) => o.saved?.(id) ?? false,
      ...(o.liveSessionId ? { liveSessionId: (pid: number) => o.liveSessionId?.(pid) ?? Promise.resolve(null) } : {}),
      ...(o.transcript ? { transcriptPath: (cwd: string, id: string) => o.transcript?.(cwd, id) ?? null } : {}),
      newSessionId: () => `11111111-2222-3333-4444-${String(++ids).padStart(12, '0')}`,
    },
    platform: {
      home: o.home,
      monoS,
      ...(o.mayRun ? { mayRun: o.mayRun } : {}),
      where: (id) => ({
        attach: `talos-app supervise attach ${id}`,
        restart: `talos-app supervise restart-thread ${id}`,
        machine: 'devbox',
      }),
    },
    post: async (thread, text, q) => {
      const out = o.postOutcome?.() ?? 'sent'
      trace(['post', thread, text, out])
      if (out === 'sent') {
        posts.push([thread, text])
        quiet.push(q)
      }
      return out
    },
    ...(o.sdk ? { sdk: o.sdk } : {}),
    audit: (e, f) => {
      trace(['audit', e, f ?? null])
      audit.push([e, f])
    },
  }
  return {
    port,
    clock,
    hosts,
    posts,
    quiet,
    plans,
    reaps,
    reapFroms,
    audit,
    events: () => audit.map(([e]) => e),
    setPlan: (f: typeof planNow) => {
      planNow = f
    },
    /** What config.json says about the dedicated threads from now on. */
    setThreads: (f: () => WorkerThread[] | null) => {
      threadsNow = f
    },
    setProcs: (f: () => WorkerProc[] | null) => {
      procs = f
    },
    /** The wall clock jumps (set, corrected, a resume); the monotonic and boot clocks do not. */
    jumpWall: (ms: number) => {
      skew += ms
    },
    /** This port's own wall time (what the fake clock and any jump say), whatever `setWall` has put in its place. */
    wall: ownWall,
    /** The wall time the lifecycle reads from now on (another supervisor's clock, or this one shifted). */
    setWall: (f: () => number) => {
      wallFn = f
    },
    boot: bootMs,
    host: (id = 'trip') => hosts.get(id) as FakeWorkerHost,
  }
}
