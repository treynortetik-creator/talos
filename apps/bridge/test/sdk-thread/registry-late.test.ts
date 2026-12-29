// A saved-sessions file (or one thread's entry in it) that cannot be read while the bridge starts and reads again later:
// the thread goes on with its saved conversation, and nothing is written over it meanwhile. The real store on a real file, and the
// runner as the supervise command builds it (src/sdk-thread/wiring.ts), on the testkit's fake `query`.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkerEntry, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { sdkWorkersPath } from '../../src/worker/files.ts'
import { peekHandoff } from '../../src/worker-lifecycle/index.ts'

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SAVED = '11111111-2222-4333-8444-555555555555'
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

function rig(list: { now: WorkerThread[] } = { now: [SDK] }, owed = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdklate-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  let ids = 0
  fileSdkStore(home).save('trip', {
    entry: WorkerEntry.parse({ state: 'parked', session_id: SAVED, tmux: 't-trip', cwd: SDK.cwd, runtime: 'sdk' }),
    owed,
    start: null,
  })
  const path = sdkWorkersPath(home)
  const good = readFileSync(path, 'utf8')
  const w = createSdkRunner({
    home,
    sealOk: () => true,
    threads: () => list.now,
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    post: async () => 'sent',
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
    sessionSaved: () => true,
    newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => {},
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  const tick = async () => {
    await w.tick()
    await flush()
  }
  return {
    home,
    sdk,
    runner: w.runner,
    tick,
    tear: () => writeFileSync(path, good.slice(0, 40)),
    fix: () => writeFileSync(path, good),
    entry: () => JSON.parse(readFileSync(path, 'utf8')).threads.trip,
  }
}
type Rig = ReturnType<typeof rig>

const resumed = (x: Rig) => {
  expect(x.sdk.children.length).toBe(1)
  expect(x.sdk.last().options.resume).toBe(SAVED)
  expect(x.entry().session_id).toBe(SAVED)
}

describe('a registry that could not be read at start and reads again', () => {
  it('a message the saved entry still owed is delivered once the file reads, with no new message', async () => {
    const x = rig(undefined, true)
    x.tear()
    await x.runner.restore()
    await x.tick()
    x.fix()
    await x.tick()
    resumed(x)
    expect(x.sdk.last().inputs.length).toBe(1)
  })
})

describe('a switch to the pane engine while it cannot be read', () => {
  it('waits, and hands the saved conversation over once it reads', async () => {
    const list = { now: [SDK] }
    const x = rig(list)
    x.tear()
    await x.runner.restore()
    await x.tick()
    list.now = [{ ...SDK, runtime: 'cli' }]
    await x.tick()
    expect(x.runner.owns('trip')).toBe(true) // the pane engine starts nothing blank meanwhile
    expect(peekHandoff(x.home, 'trip')).toBeNull()
    x.fix()
    await x.tick()
    expect(x.runner.owns('trip')).toBe(false)
    expect(peekHandoff(x.home, 'trip')?.sessionId).toBe(SAVED)
    expect(x.sdk.children.length).toBe(0)
  })
})
