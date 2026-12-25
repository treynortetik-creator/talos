// A Mac where the SDK gives up (0.1.36 batch B): Main must never end with two owners or none. The hosted stdio bridge is closed so the app's
// pane start finds nobody holding the channel, the SDK host does not retry beside the pane, and the bridge tells the owner when the app that
// said it would speak did not. Fake SDK, fake bridge spies, fake app signals; nothing real runs.
import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { FakeRelay, fakeSdkQuery, t, waitFor } from '@talos-app/testkit'
import { runCli } from '../../src/cli.ts'
import { MAIN_APP_PANE_FILE, MAIN_LIVE_FILE, raiseMainWake } from '../../src/main-wake.ts'
import { applyControl, claimControl, stopMarkerKind, stopMarkerText } from '../../src/supervisor/cli.ts'
import { releaseLock, SUPERVISOR_FILES, takeLock } from '../../src/supervisor/lock.ts'
import { MainBridge } from '../../src/supervisor/main-bridge.ts'
import { macMainWiring } from '../../src/supervisor/main-mac-wiring.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { mainStateText, writeMainState } from '../../src/supervisor/main-state.ts'
import { readBridgePid } from '../../src/supervisor/takeover.ts'
import { startHarness } from '../helpers.ts'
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

it('R1-1: after the give-up an explicit start waits for the app’s pane to be gone (paneGone), then starts the SDK', async () => {
  const w = world({ login: { HOME: '/nohome/alex' } })
  w.deps.macSdk = macOf({ HOME: '/nohome/alex' })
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
    '/nohome/alex/h',
    '/nohome/alex',
    () => {},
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

it('#2426: the app opens later: the bridge is closed for good before the claim goes, then the pane is the app’s', async () => {
  const { w, main, app, claim } = awayWorld()
  const bridge = hostedBridge(w, main)
  await crashUntilGaveUp(w, main)
  expect(bridge.state.live).toBe(true)
  app.here = true
  await w.advance(main, 100) // open, and has not said yet that it takes Main: nothing is handed over to nobody
  expect(bridge.state.live).toBe(true)
  beat(w)
  let claimedAtClose = false
  const inner = (main as unknown as { sdk: { bridge: { close: () => Promise<void> } } }).sdk.bridge
  const close = inner.close
  inner.close = async () => {
    claimedAtClose = claim()?.pid === process.pid
    await close()
  }
  await main.tick()
  expect(claimedAtClose).toBe(true)
  expect(bridge.state.live).toBe(false)
  expect(claim()).toBeNull()
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'crash_loop', paneRunBy: 'app' })
  // it changed its setting to Terminal instead: the claim must not hold its pane either (below); here nothing starts beside it
  const children = w.sdk.children.length
  raiseMainWake(w.home)
  for (let i = 0; i < 5; i++) {
    beat(w, 'cli')
    await w.advance(main, 20)
  }
  expect(w.sdk.children).toHaveLength(children)
  expect(bridge.state.live).toBe(false)
})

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

it('#2426: a supervisor that quits closes its bridge first, then lets go of the claim; nothing is taken back while it quits', async () => {
  const { w, main, claim } = awayWorld()
  const bridge = hostedBridge(w, main)
  await crashUntilGaveUp(w, main)
  expect(claim()?.pid).toBe(process.pid)
  main.halt()
  expect(claim()?.pid).toBe(process.pid) // the bridge is still closing: an app that waits must not start its pane yet
  await main.idle()
  expect(bridge.state.live).toBe(false)
  expect(claim()).toBeNull()

  const b = awayWorld()
  hostedBridge(b.w, b.main)
  b.app.here = true
  await crashUntilGaveUp(b.w, b.main)
  b.app.here = false
  for (let i = 0; i < 5; i++) await b.w.advance(b.main, 20)
  const looking = (b.main as unknown as { takeBackFromApp(): Promise<void> }).takeBackFromApp()
  b.main.halt() // while it looks for the app
  await looking
  await b.main.idle()
  expect(b.claim()).toBeNull()
})

it(
  '#2426: a real bridge whose restart fails with the app closed comes back by itself, stays away while another bridge runs, and goes when the app opens',
  async () => {
    const { w, main, app } = awayWorld()
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '', TALOS_APP_POLL_MS: '300' })
    const relay = await new FakeRelay({ bridgeAuth: 'off' }).start()
    const quiet = {
      out: () => {},
      err: () => {},
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    let fault = false
    let launches = 0
    const events: string[] = []
    const bridge = new MainBridge(undefined, undefined, (e) => events.push(e), {
      baseMs: 10,
      maxMs: 40,
      slowMs: 40,
      makeTransport: (p) => {
        launches++
        return new StdioClientTransport(fault ? { ...p, command: 'false', args: [] } : p)
      },
    })
    const inner = (main as unknown as { sdk: { bridge: MainBridge } }).sdk
    bridge.mayRelaunch = inner.bridge.mayRelaunch
    inner.bridge = bridge
    expect(takeLock(w.home)).toBe(true)
    try {
      expect(await runCli(['init', '--relay-url', relay.httpUrl], quiet, { TALOS_APP_HOME: w.home })).toBe(0)
      await main.start()
      expect(main.status().phase).toBe('running')
      await waitFor(() => relay.bridgeConnected, t(20_000), 'the bridge is connected')
      // the owner's Restart of a broken bridge, with a start that fails
      fault = true
      await main.stop({ quiet: true })
      await main.closeBridge()
      await main.start()
      await main.reviveBridge()
      expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
      await main.tick()
      await waitFor(() => events.includes('main_bridge_restart_failed'), t(10_000), 'it is retried')
      app.otherBridge = true // someone started Claude by hand meanwhile: its bridge is not taken down
      await waitFor(() => events.includes('main_bridge_restart_waits'), t(10_000), 'it stays away')
      const before = launches
      fault = false
      await new Promise((r) => setTimeout(r, t(200))) // timing-ok: negative window: several retry delays with another bridge up
      expect(launches).toBe(before)
      app.otherBridge = false
      await waitFor(() => relay.bridgeConnected, t(20_000), 'the bridge is back without a tap')
      app.here = true
      beat(w)
      await main.tick()
      await waitFor(() => !relay.bridgeConnected, t(10_000), 'the bridge went when the app took over')
      const after = launches
      await new Promise((r) => setTimeout(r, t(200))) // timing-ok: negative window: a closed bridge must not come back
      expect(launches).toBe(after)
      expect(main.status().paneRunBy).toBe('app')
    } finally {
      main.halt()
      await main.idle()
      await bridge.close()
      releaseLock(w.home)
      await relay.stop()
    }
  },
  t(90_000),
)

it(
  '#1759: a helper that restarts while the Stop stands brings up the bridge alone, and the phone’s Start runs Main on it',
  async () => {
    const { w, main } = awayWorld()
    const phone = await startHarness({ home: w.home, startBridge: false })
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '' })
    mkdirSync(join(w.home, 'run'), { recursive: true })
    w.deps.publish = (s) => writeMainState(w.home, mainStateText(s))
    writeFileSync(join(w.home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\n`)
    writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), stopMarkerText('stop'))
    expect(takeLock(w.home)).toBe(true)
    try {
      await main.attachOrStart(false)
      await main.tick()
      await phone.relay.expectFrame('hello', (f) => f.role === 'bridge')
      // a Start sent before the relay has counted the Mac online is refused as mac_offline
      await phone.relay.expectFrame('presence', (f) => f.bridge_online === true, { direction: 'to_app' })
      await waitFor(
        () => phone.relay.frames.some((f) => f.frame.type === 'health.beat' && f.frame.beat.main === 'stopped'),
        t(20_000),
        'a beat says Main is stopped',
      )
      expect(w.sdk.children).toHaveLength(0)
      expect(existsSync(join(w.home, MAIN_LIVE_FILE))).toBe(false)
      const pid = readBridgePid(join(w.home, 'bridge.pid'))?.record
      expect(pid?.pid).toBeGreaterThan(1)
      const req = await phone.app.sendAgentRecover('start')
      const answer = await phone.relay.expectFrame('agent.recover.result', (r) => r.control_id === req.control_id, {
        answerTo: req,
      })
      expect(answer.ok).toBe(true)
      await applyControl(w.home, claimControl(join(w.home, SUPERVISOR_FILES.control)), main)
      expect(main.status().phase).toBe('running')
      expect(w.sdk.children).toHaveLength(1)
      expect(stopMarkerKind(w.home)).toBe('none')
      expect(readBridgePid(join(w.home, 'bridge.pid'))?.record).toEqual(pid)
    } finally {
      main.halt()
      await main.idle()
      await (main as unknown as { sdk: { bridge: MainBridge } }).sdk.bridge.close()
      releaseLock(w.home)
      await phone.stop()
    }
  },
  t(60_000),
)
