// A Mac where the SDK gives up (0.1.36 batch B): Main must never end with two owners or none. The hosted stdio bridge is closed so the app's
// pane start finds nobody holding the channel, the SDK host does not retry beside the pane, and the bridge tells the owner when the app that
// said it would speak did not. Fake SDK, fake bridge spies, fake app signals; nothing real runs.
import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSdkQuery } from '@talos-app/testkit'
import { MAIN_APP_PANE_FILE, MAIN_SDK_FELLBACK_FILE, raiseMainWake } from '../../src/main-wake.ts'
import { macMainWiring } from '../../src/supervisor/main-mac-wiring.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { macOf, world } from './config-dir-world.ts'

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
type W = ReturnType<typeof world>

/** The app's heartbeat as of the world's clock: it says it falls back (`fallback: 1`) and Main is on the SDK. */
const beat = (w: W, active: 'sdk' | 'cli' = 'sdk') => {
  mkdirSync(join(w.home, 'run'), { recursive: true })
  writeFileSync(
    join(w.home, MAIN_APP_PANE_FILE),
    JSON.stringify({ active, pane_pid: 0, at: w.deps.wallMs(), fallback: 1 }),
  )
}

/** A bridge the SDK host "hosts": attach starts it (bridge.pid names it), close ends it (bridge.pid goes). */
function hostedBridge(w: W, main: MainRuntime) {
  const state = { live: false, closes: 0, attachFails: false }
  const pid = join(w.home, 'bridge.pid')
  const bridge = (main as unknown as { sdk: { bridge: { attach: () => Promise<void>; close: () => Promise<void> } } })
    .sdk.bridge
  bridge.attach = async () => {
    if (state.attachFails) throw new Error('the bridge could not start')
    state.live = true
    writeFileSync(pid, JSON.stringify({ pid: 4242, started_at: 'x', instance: 'x' }))
  }
  bridge.close = async () => {
    state.closes++
    state.live = false
    rmSync(pid, { force: true })
  }
  return { state, pidNamesBridge: () => existsSync(pid) }
}

const macWorld = (o: Parameters<typeof world>[0] = { login: { HOME: '/home/alex' } }) => {
  const w = world(o)
  w.deps.macSdk = macOf({ HOME: '/home/alex' })
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => true })
  return { w, main, bridge: hostedBridge(w, main) }
}

/** Crashes the child until the host gives up (crash_loop), the app's heartbeat going on as it does. */
async function crashUntilGaveUp(w: W, main: MainRuntime) {
  beat(w)
  await main.attachOrStart(true)
  await w.advance(main, 6)
  for (let i = 0; i < 12 && main.status().phase !== 'stopped'; i++) {
    beat(w)
    w.sdk.last().exit(1)
    await flush()
    if (main.status().phase === 'stopped') break // the exit handler ended it: no time passes before the next look
    await w.advance(main, 70)
    beat(w)
    await flush()
  }
  await main.tick() // the same instant: the host's give-up is settled (bridge closed, app side)
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'crash_loop' })
}

const stoppedTells = (w: W) => w.events.filter((e) => e.kind === 'stopped')

it('R1-1: a Mac crash loop closes the hosted bridge, moves Main to the app side with the stop kept, and starts nothing the next tick', async () => {
  const { w, main, bridge } = macWorld()
  await crashUntilGaveUp(w, main)
  expect(bridge.state.live).toBe(false)
  expect(bridge.state.closes).toBeGreaterThan(0)
  expect(bridge.pidNamesBridge()).toBe(false)
  // the app side: the stop stays readable for the app (it falls back from it) and the pane is the app's
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'crash_loop', paneRunBy: 'app' })
  const children = w.sdk.children.length
  for (let i = 0; i < 3; i++) {
    beat(w)
    await w.advance(main, 6)
    await flush()
  }
  expect(w.sdk.children).toHaveLength(children)
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'crash_loop', paneRunBy: 'app' })
  expect(w.pane.launches).toHaveLength(0)
})

it('R1-1: after the give-up an explicit start waits for the app’s pane to be gone (paneGone), then starts the SDK', async () => {
  const w = world({ login: { HOME: '/home/alex' } })
  w.deps.macSdk = macOf({ HOME: '/home/alex' })
  const app = { paneUp: false }
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => !app.paneUp })
  await crashUntilGaveUp(w, main)
  const children = w.sdk.children.length
  app.paneUp = true // the app's fallback pane came up
  await main.start()
  expect(w.sdk.children).toHaveLength(children) // never beside the pane
  app.paneUp = false
  await w.advance(main, 6)
  await flush()
  expect(w.sdk.children.length).toBe(children + 1)
  await main.stop()
})

it('R1-3: a start_failed with a fresh fallback heartbeat is not retried by an owner message beside the app’s pane, and no blocked tell comes', async () => {
  const { w, main, bridge } = macWorld()
  bridge.state.attachFails = true // a start that is refused at the bridge step: stopped as start_failed, with no resume-missing marker
  beat(w)
  await main.attachOrStart(true)
  for (let i = 0; i < 3; i++) {
    beat(w)
    await w.advance(main, 6)
    await flush()
  }
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
  expect(bridge.state.live).toBe(false)
  const children = w.sdk.children.length
  raiseMainWake(w.home)
  for (let i = 0; i < 3; i++) {
    beat(w)
    await w.advance(main, 6)
    await flush()
  }
  expect(w.sdk.children).toHaveLength(children)
  expect(w.audit).not.toContain('main_sdk_retry_on_message')
  expect(w.events.filter((e) => e.kind === 'blocked')).toHaveLength(0)
  expect(main.status().phase).toBe('stopped')
})

/** The app wiring's own look at whether the app is there to keep its word (the seams replace `ps` and the quit marker). */
const appState = (running: boolean | undefined, quitAt: number | null) =>
  macMainWiring(
    '/home/alex/h',
    '/home/alex',
    () => {},
    (env) => env,
    async () => [],
    () => {},
    {
      appRunning: async () => running,
      quitMarker: () => (quitAt === null ? null : JSON.stringify({ at: quitAt })),
      bootMs: () => 1,
    },
  ).appSpeaks

for (const [name, running, quitAt, told] of [
  ['the app runs and nothing quit', true, null, false],
  ['the owner quit the app (marker of this boot)', true, 5, true],
  ['the app is not running', false, null, true],
  ['the process look could not tell', undefined, null, true],
] as const)
  it(`R1-4: a fresh fallback heartbeat, ${name}: the crash loop ${told ? 'is told' : 'is left to the app'}`, async () => {
    const { w, main } = macWorld()
    w.deps.appSpeaks = appState(running, quitAt)
    await crashUntilGaveUp(w, main)
    expect(stoppedTells(w)).toHaveLength(told ? 1 : 0)
    if (told) expect((stoppedTells(w)[0] as { reason?: string }).reason).toBe('crash_loop')
  })

it('R1-4: a heartbeat with no follow-up (no fell-back mark, the app still says sdk): the stop is told after one heartbeat, not before', async () => {
  const { w, main } = macWorld()
  await crashUntilGaveUp(w, main)
  expect(stoppedTells(w)).toHaveLength(0) // the app said it would speak
  await w.advance(main, 20)
  beat(w)
  expect(stoppedTells(w)).toHaveLength(0) // inside the interval
  for (let i = 0; i < 3; i++) {
    beat(w)
    await w.advance(main, 6)
  }
  expect(stoppedTells(w).map((e) => (e as { reason?: string }).reason)).toEqual(['crash_loop'])
  for (let i = 0; i < 3; i++) await w.advance(main, 6)
  expect(stoppedTells(w)).toHaveLength(1) // once
})

for (const [name, act] of [
  ['the fell-back mark appears', (w: W) => writeFileSync(join(w.home, MAIN_SDK_FELLBACK_FILE), '1')],
  ['the heartbeat turns to cli', (w: W) => beat(w, 'cli')],
] as const)
  it(`R1-4: when ${name} within the interval, the bridge stays silent`, async () => {
    const { w, main } = macWorld()
    await crashUntilGaveUp(w, main)
    mkdirSync(join(w.home, 'run'), { recursive: true })
    act(w)
    for (let i = 0; i < 8; i++) {
      await w.advance(main, 6)
      if (name.startsWith('the heartbeat')) beat(w, 'cli')
    }
    expect(stoppedTells(w)).toHaveLength(0)
  })

it('R2-1: a signed-out start is the sign-in flow’s: Main stays on the SDK with its bridge, and no stopped tell comes after a heartbeat', async () => {
  const w = world({ login: { HOME: '/home/alex' } })
  w.deps.macSdk = macOf({ HOME: '/home/alex' })
  const signedOut = fakeSdkQuery({ account: null })
  const main = new MainRuntime(w.home, w.deps, signedOut.queryFn, undefined, { paneGone: async () => true })
  const bridge = hostedBridge(w, main)
  beat(w)
  await main.attachOrStart(true)
  const closes = bridge.state.closes
  expect(main.signedOut()).toBe(true)
  for (let i = 0; i < 9; i++) {
    beat(w)
    await w.advance(main, 6)
    await flush()
  }
  expect(main.signedOut()).toBe(true) // still the SDK side
  expect(main.status().paneRunBy).toBeUndefined()
  expect(bridge.state.closes).toBe(closes) // the hosted bridge was not closed for a pane
  expect(stoppedTells(w)).toHaveLength(0)
})

it('R2-2: a start_failed whose note was already sent as a line is not told again after the heartbeat interval', async () => {
  const { w, main, bridge } = macWorld()
  bridge.state.attachFails = true
  beat(w)
  await main.attachOrStart(true)
  for (let i = 0; i < 9; i++) {
    beat(w)
    await w.advance(main, 6)
    await flush()
  }
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
  expect(w.lines()).toHaveLength(1) // the note, once
  expect(stoppedTells(w)).toHaveLength(0)
})
