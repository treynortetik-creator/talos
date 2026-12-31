// The module's scenario harness: the thread-session lifecycle on the testkit's fake port and fake clock, with the helpers every
// scenario file uses. A scenario
// drives it the way a host does: `tick(s)` moves the fake clock s seconds and lets the heartbeat pass that follows end, and the
// owner's asks go through `submit`. `m` is a thin face over submit and the testing peeks (state, entry, start, park, stop, restart).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeWorkerPort } from '@talos-app/testkit'
import { LoginEnvCache } from '../../src/supervisor/login-env.ts'
import { writeReady } from '../../src/worker/files.ts'
import { createWorkerLifecycle, type WorkerIntent } from '../../src/worker-lifecycle/index.ts'
import { noticesSettled, passDone, stateOf } from '../../src/worker-lifecycle/testing.ts'

export const TRIP = FAKE_THREAD

const homes: string[] = []
/** Removes the temp homes the scenarios made: call it from an afterEach. */
export const cleanupHomes = () => {
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true })
}

export type SetupOptions = {
  threads?: WorkerThread[]
  saved?: (id: string) => boolean
  liveSessionId?: (pid: number) => Promise<string | null>
  maxLive?: () => number | null
  /** The SDK runner beside the lifecycle (WorkerPort.sdk). */
  sdk?: { owns(id: string): boolean; live(): number }
}

export function setup(o: SetupOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'talos-workers-'))
  homes.push(home)
  const clock = fakeClock('2026-11-10T12:00:00.000Z')
  let monoS = () => 0
  const env = new LoginEnvCache(
    async () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    () => monoS(),
  )
  const fake = fakeWorkerPort(clock, {
    home,
    ...(o.threads ? { threads: o.threads } : {}),
    loginEnv: { refreshIfDue: () => env.refreshIfDue(), current: () => env.current() },
    ...(o.saved ? { saved: o.saved } : {}),
    ...(o.liveSessionId ? { liveSessionId: o.liveSessionId } : {}),
    ...(o.maxLive ? { maxLive: o.maxLive } : {}),
    ...(o.sdk ? { sdk: o.sdk } : {}),
  })
  monoS = fake.port.platform.monoS
  const lifecycle = createWorkerLifecycle(fake.port, fake.clock, {})

  let asks = 0
  const submit = async (thread: string, intent: WorkerIntent) => {
    await lifecycle.submit(`ask-${++asks}`, thread, intent)
  }
  /** The owner's asks and the peeks a scenario reads. */
  const m = {
    state: (id: string) => stateOf(lifecycle, id),
    start: (id: string) => submit(id, { kind: 'start' }),
    stop: (id: string) => submit(id, { kind: 'stop' }),
  }

  /** The clock moves `s` seconds (all three clocks), the heartbeat's pass runs, and the login read and every notice answer. */
  const tick = async (s = 1) => {
    clock.jump(s * 1000)
    await passDone(lifecycle)
    await new Promise((r) => setTimeout(r, 0)) // the login env read answers
    await noticesSettled(lifecycle)
  }
  return {
    m,
    lifecycle,
    setThreads: fake.setThreads,
    setProcs: fake.setProcs,
    home,
    tick,
    wall: fake.wall,
    host: fake.host,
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
