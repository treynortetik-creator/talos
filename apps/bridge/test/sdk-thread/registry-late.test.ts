// A saved-sessions file that cannot be read while the bridge starts and reads again later: the thread goes on with its saved conversation.
import { afterEach, expect, it } from 'bun:test'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WorkerEntry, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { sdkWorkersPath, workerDir, workersJsonPath, writeWake } from '../../src/worker/files.ts'
import { peekHandoff, SDK_HOLD_S } from '../../src/worker-lifecycle/index.ts'
import { testTempDir } from '../temp-dirs.ts'
import { cleanupHomes, live, setup } from '../worker-lifecycle/harness.ts'
import { flush, SID } from './rig.ts'

afterEach(cleanupHomes)

const SAVED = '11111111-2222-4333-8444-555555555555'
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

async function rig(list = { now: [SDK] }, owed = false, beside?: { home: string; wall(): number }) {
  const home = beside?.home ?? realpathSync(testTempDir('talos-sdklate-'))
  const clock = fakeClock(beside && new Date(beside.wall()).toISOString())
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
    newSessionId: () => SID(++ids),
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
  writeFileSync(path, good.slice(0, 40))
  await w.runner.restore()
  await tick()
  return { home, sdk, runner: w.runner, tick, fix: () => writeFileSync(path, good) }
}

it('delivers the saved message once the registry reads, with no new message', async () => {
  const x = await rig(undefined, true)
  x.fix()
  await x.tick()
  expect(x.sdk.children.length).toBe(1)
  expect(x.sdk.last().options.resume).toBe(SAVED)
  expect(x.sdk.last().inputs.length).toBe(1)
})

it('waits for the registry before handing the saved conversation to the pane', async () => {
  const list = { now: [SDK] }
  const x = await rig(list)
  list.now = [{ ...SDK, runtime: 'cli' }]
  await x.tick()
  expect(x.runner.owns('trip')).toBe(true)
  expect(peekHandoff(x.home, 'trip')).toBeNull()
  x.fix()
  await x.tick()
  expect(x.runner.owns('trip')).toBe(false)
  expect(peekHandoff(x.home, 'trip')).toMatchObject({ sessionId: SAVED, folder: SDK.cwd })
  expect(x.sdk.children.length).toBe(0)
})

it('a quiet pane waits for jobs and drafts, even past the handover limit', async () => {
  let reads = 0
  const x = setup({ liveSessionId: async () => SID(++reads) })
  await live(x)
  const pane = x.host()
  const pid = pane.pid
  pane.box = 'half a line'
  const message = (id = 'm_01ARZ3NDEKTSV4RRFFQ69G5FAV', at = new Date(x.wall()).toISOString()) =>
    writeWake(x.home, { v: 1, thread_id: 'trip', reason: 'message', action: 'pointer', message_ids: [id], at })
  message()
  await x.tick()
  x.setThreads(() => [SDK])
  x.setProcs(() => [
    { pid, ppid: 1, name: 'claude' },
    { pid: pid + 1, ppid: pid, name: 'bash' },
  ])
  pane.box = ''
  await x.tick()
  expect(pane.submitted.length).toBe(1) // the message that waited is typed now, not after the move
  message()
  await rig(undefined, false, x) // the runner's pass leaves a new one to the pane
  await x.tick()
  expect(pane.submitted.length).toBe(2)
  const swap = (path: string, a: string, b: string) => writeFileSync(path, readFileSync(path, 'utf8').replace(a, b))
  const wake = join(workerDir(x.home, 'trip'), 'wake')
  message()
  swap(wake, 'pointer', 'restart')
  await x.tick()
  expect(existsSync(wake)).toBe(true) // the Mac app's taps lie here too: the pane leaves a Restart
  await rig(undefined, false, x)
  expect(existsSync(wake)).toBe(false) // and the runner takes it
  swap(workersJsonPath(x.home), '"takes_switching_messages"', '"older_app"')
  message()
  await rig(undefined, false, x)
  expect(existsSync(wake)).toBe(false) // an older Mac app would leave a message lying: the runner's too
  x.setProcs(() => null)
  await x.tick()
  x.setProcs(() => [])
  pane.screen = []
  await x.tick()
  expect(reads).toBe(0)
  pane.screen = null
  await x.tick()
  pane.box = 'still writing'
  await x.tick(SDK_HOLD_S)
  pane.box = ''
  await x.tick()
  expect(pane.signals).toEqual([])
  await x.tick(60)
  await x.tick()
  expect(reads).toBe(2)
  expect(pane.signals).toEqual(['SIGTERM'])
})
