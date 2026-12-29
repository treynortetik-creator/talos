// A Mac where the SDK gives up (0.1.36 batch B): Main must never end with two owners or none. The hosted stdio bridge is closed so the app's
// pane start finds nobody holding the channel, the SDK host does not retry beside the pane, and the bridge tells the owner when the app that
// said it would speak did not. Fake SDK, fake bridge spies, fake app signals; nothing real runs.
import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSdkQuery } from '@talos-app/testkit'
import { MAIN_APP_PANE_FILE, MAIN_LIVE_FILE } from '../../src/main-wake.ts'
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

const macWorld = (o: Parameters<typeof world>[0] = { login: { HOME: '/nohome/alex' } }) => {
  const w = world(o)
  w.deps.macSdk = macOf({ HOME: '/nohome/alex' })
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

it('R2-1: a signed-out start is the sign-in flow’s: Main stays on the SDK with its bridge, and no stopped tell comes after a heartbeat', async () => {
  const w = world({ login: { HOME: '/nohome/alex' } })
  w.deps.macSdk = macOf({ HOME: '/nohome/alex' })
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

/** A Mac whose Talos app comes and goes: `here` is its process, `beat()` its heartbeat, `paneUp` a pane that still runs. */
function awayWorld() {
  const w = world({ login: { HOME: '/nohome/alex' } })
  w.deps.macSdk = macOf({ HOME: '/nohome/alex' })
  const published: Array<{ phase: string; paneRunBy?: string }> = []
  w.deps.publish = (s) => published.push(s)
  const app = { here: false, paneUp: false, otherBridge: false }
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, {
    paneGone: async () => !app.paneUp,
    appHere: async () => app.here,
    otherBridge: () => app.otherBridge,
  })
  const live = join(w.home, MAIN_LIVE_FILE)
  const claim = () =>
    existsSync(live) ? (JSON.parse(readFileSync(live, 'utf8')) as { pid: number; at: number }) : null
  return { w, main, app, published, claim }
}

it('#2426: an app that leaves after it was handed Main gives it back, but not while its pane runs or the owner’s Stop stands', async () => {
  for (const held of ['nothing', 'pane', 'stop'] as const) {
    const { w, main, app, claim } = awayWorld()
    const bridge = hostedBridge(w, main)
    let retries = 0
    ;(main as unknown as { sdk: { bridge: { retryIfDown: () => void } } }).sdk.bridge.retryIfDown = () => {
      retries++
    }
    app.here = true
    await crashUntilGaveUp(w, main)
    expect(bridge.state.live).toBe(false)
    expect(main.status().paneRunBy).toBe('app')
    app.here = false
    app.paneUp = held === 'pane'
    if (held === 'stop') await main.stop()
    for (let i = 0; i < 8; i++) await w.advance(main, 20)
    expect(retries).toBe(held === 'nothing' ? 1 : 0)
    expect(claim()?.pid).toBe(held === 'nothing' ? process.pid : undefined)
    if (held === 'nothing') {
      expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'crash_loop' })
      expect(main.status().paneRunBy).toBeUndefined()
    } else expect(main.status().paneRunBy).toBe('app')
    main.halt()
    await main.idle()
    expect(claim()).toBeNull()
  }
})
