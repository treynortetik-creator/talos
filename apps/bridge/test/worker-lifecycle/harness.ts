// The module's scenario harness: the thread-session lifecycle on the testkit's fake port and fake clock, with the helpers every
// scenario file uses (the old workers.test.ts's setup() (split into the scenario files here), kept in shape so a scenario moves over by changing its import). A scenario
// drives it the way a host does: `tick(s)` moves the fake clock s seconds and lets the heartbeat pass that follows end, and the
// owner's asks go through `submit`. `m` is a thin face over submit and the testing peeks (state, entry, start, park, stop, restart).
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parseWorkersFile,
  type WorkerPlan,
  type WorkerPlanRequest,
  type WorkerPostOutcome,
  type WorkerProc,
  type WorkerStartRefusal,
  type WorkerThread,
} from '@talos-app/protocol'
import { FAKE_THREAD, type FakeWorkerHost, fakeClock, fakeWorkerPort } from '@talos-app/testkit'
import { LoginEnvCache } from '../../src/supervisor/login-env.ts'
import { workersJsonPath, writeReady } from '../../src/worker/files.ts'
import { createWorkerLifecycle, type WorkerIntent } from '../../src/worker-lifecycle/index.ts'
import { engineOf, inspect, noticesSettled, passDone, stateOf } from '../../src/worker-lifecycle/testing.ts'
import { TraceRecorder } from './trace.ts'

export const TRIP = FAKE_THREAD

const homes: string[] = []
/** Removes the temp homes the scenarios made: call it from an afterEach. */
export const cleanupHomes = () => {
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true })
}

export type SetupOptions = {
  threads?: WorkerThread[]
  env?: boolean
  saved?: (id: string) => boolean
  plan?: (p: WorkerPlanRequest) => WorkerPlan
  /** Another supervisor on the same home and the same panes. */
  home?: string
  /** A supervisor that runs on this home (another one's) while the scenario keeps its own temp folder as `home`. */
  shareHome?: string
  /** The HOME of the login environment the workers start with (default /home/alex). */
  loginHome?: string
  hosts?: Map<string, FakeWorkerHost>
  maxLive?: () => number | null
  realFolder?: (cwd: string) => string | null
  agentDir?: string
  mainNarrowed?: () => string | null
  parentFolderProblem?: (parentCwd: string) => string | null
  preflight?: (threadId: string, baseEnv: Record<string, string>) => WorkerStartRefusal | null
  mainSignedIn?: () => boolean
  postOutcome?: () => WorkerPostOutcome
  updates?: {
    on?: () => boolean | null
    governor?: () => string | null
    defaultThread?: string | null
    release?: () => string | null
  }
  procTable?: () => WorkerProc[] | null
  reapFails?: boolean
  mayRun?: () => boolean
  /** Is this pid the pane of a launch with this nonce (none: the port offers no proof, nothing is taken). */
  paneProof?: (pid: number, nonce: string) => boolean
  transcript?: (cwd: string, sessionId: string) => string | null
  /** The conversation the pane with this pid runs now (BSUP-6). */
  liveSessionId?: (pid: number) => Promise<string | null>
  /** How many events the stream keeps (default 200). */
  eventBuffer?: number
  /** The SDK runner beside the lifecycle (WorkerPort.sdk). */
  sdk?: { owns(id: string): boolean; live(): number }
}

export function setup(o: SetupOptions = {}) {
  const home = o.home ?? mkdtempSync(join(tmpdir(), 'talos-workers-'))
  homes.push(home)
  const clock = fakeClock('2026-11-10T12:00:00.000Z')
  const rec = new TraceRecorder(home)
  let monoS = () => 0
  let envOff = false
  const env = new LoginEnvCache(
    async () => (o.env === false ? null : { PATH: '/usr/bin', HOME: o.loginHome ?? '/home/alex' }),
    () => monoS(),
  )
  const fake = fakeWorkerPort(clock, {
    home: o.shareHome ?? home,
    ...(o.threads ? { threads: o.threads } : {}),
    ...(o.hosts ? { hosts: o.hosts } : {}),
    // a test may take the login environment away (setEnv(false)): a start then waits, as with none read yet
    loginEnv: { refreshIfDue: () => env.refreshIfDue(), current: () => (envOff ? null : env.current()) },
    ...(o.saved ? { saved: o.saved } : {}),
    ...(o.plan ? { plan: o.plan } : {}),
    ...(o.maxLive ? { maxLive: o.maxLive } : {}),
    ...(o.realFolder ? { realFolder: o.realFolder } : {}),
    ...(o.agentDir ? { agentDir: o.agentDir } : {}),
    ...(o.mainNarrowed ? { mainNarrowed: o.mainNarrowed } : {}),
    ...(o.parentFolderProblem ? { parentFolderProblem: o.parentFolderProblem } : {}),
    ...(o.preflight ? { preflight: o.preflight } : {}),
    ...(o.mainSignedIn ? { mainSignedIn: o.mainSignedIn } : {}),
    ...(o.postOutcome ? { postOutcome: o.postOutcome } : {}),
    ...(o.updates ? { updates: o.updates } : {}),
    ...(o.procTable ? { procTable: o.procTable } : {}),
    ...(o.reapFails ? { reapFails: o.reapFails } : {}),
    ...(o.mayRun ? { mayRun: o.mayRun } : {}),
    ...(o.paneProof ? { paneProof: o.paneProof } : {}),
    ...(o.transcript ? { transcript: o.transcript } : {}),
    ...(o.liveSessionId ? { liveSessionId: o.liveSessionId } : {}),
    ...(o.sdk ? { sdk: o.sdk } : {}),
    trace: (e) => rec.add(e),
  })
  monoS = fake.port.platform.monoS
  const lifecycle = createWorkerLifecycle(fake.port, fake.clock, o.eventBuffer ? { eventBuffer: o.eventBuffer } : {})

  let asks = 0
  const submit = async (thread: string, intent: WorkerIntent) => {
    await lifecycle.submit(`ask-${++asks}`, thread, intent)
  }
  /** The owner's asks and the peeks a scenario reads (the old manager's names). */
  const m = {
    state: (id: string) => stateOf(lifecycle, id),
    entry: (id: string) => inspect(lifecycle, id)?.entry,
    start: (id: string, opts: { fresh?: boolean } = {}) =>
      submit(id, { kind: 'start', ...(opts.fresh === undefined ? {} : { fresh: opts.fresh }) }),
    park: (id: string, why: 'idle' | 'cap' | 'owner' | 'crash' = 'owner') => submit(id, { kind: 'park', why }),
    stop: (id: string) => submit(id, { kind: 'stop' }),
    restart: (id: string, opts: { fresh?: boolean } = {}) =>
      submit(id, { kind: 'restart', ...(opts.fresh === undefined ? {} : { fresh: opts.fresh }) }),
    ownedPgids: () => engineOf(lifecycle).ownedPgids(),
    detach: () => lifecycle.detach(),
    noticesSettled: () => noticesSettled(lifecycle),
    /** Every session's runtime, for the few things no snapshot shows. */
    get workers() {
      return engineOf(lifecycle).workers
    },
  }

  const file = () => parseWorkersFile(readFileSync(workersJsonPath(home), 'utf8'))
  /** The clock moves `s` seconds (all three clocks), the heartbeat's pass runs, and the login read and every notice answer. */
  const tick = async (s = 1) => {
    clock.jump(s * 1000)
    await passDone(lifecycle)
    await new Promise((r) => setTimeout(r, 0)) // the login env read answers
    await noticesSettled(lifecycle)
    // a file the supervisor cannot read (registry-read.test.ts) is one the trace cannot read either: no change to record
    let text: string | null = null
    try {
      if (existsSync(workersJsonPath(home))) text = readFileSync(workersJsonPath(home), 'utf8')
    } catch {}
    rec.tick(text)
  }
  return {
    m,
    clock,
    lifecycle,
    setPlan: fake.setPlan,
    setEnv: (on: boolean) => {
      envOff = !on
    },
    setProcs: fake.setProcs,
    setThreads: fake.setThreads,
    setWall: fake.setWall,
    posts: fake.posts,
    quiet: fake.quiet,
    home,
    hosts: fake.hosts,
    plans: fake.plans,
    reaps: fake.reaps,
    reapFroms: fake.reapFroms,
    audit: fake.audit,
    events: fake.events,
    tick,
    jumpWall: fake.jumpWall,
    wall: fake.wall,
    boot: fake.boot,
    host: fake.host,
    file,
    ready: (id = 'trip') =>
      writeReady(home, {
        v: 1,
        thread_id: id,
        pid: fake.hosts.get(id)?.pid ?? 1,
        at: new Date(fake.wall()).toISOString(),
      }),
  }
}

/** Up to live: the login env read, a start, the hub's ready. */
export async function live(x: ReturnType<typeof setup>, id = 'trip') {
  await x.tick()
  await x.m.start(id)
  x.ready(id)
  await x.tick()
}
