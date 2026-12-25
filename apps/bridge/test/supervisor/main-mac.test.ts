// Main on a Mac (#238): the supervisor hosts Main on the SDK with the app's facts, and runs nothing for Main on `cli` (the app's pane).
// A fake SDK, a fake pty host that must stay unused, and a fake of the app's pane signals. `superviseHost.platform = 'darwin'` as
// sdk-thread/mac-host.test.ts does, so every test here runs on Linux too.

import { dlopen, FFIType } from 'bun:ffi'
import { afterEach, beforeEach, expect, it, setDefaultTimeout } from 'bun:test'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  AGENTS_FEATURE,
  MAIN_PANE_BY_APP_LINE,
  type MainStatus,
  SESSION_TURN_THREAD_FEATURE,
} from '@talos-app/protocol'
import { bridgeChildEnv, fakeSdkQuery, t, waitFor } from '@talos-app/testkit'
import { agentLockPath, desktopJsonPath } from '../../src/app-managed.ts'
import { openHistory } from '../../src/history-store.ts'
import { psInfo } from '../../src/lifecycle.ts'
import { mainEmitter } from '../../src/main-inbound.ts'
import {
  APP_HOLD_LOCKED_MAX_AGE_MS,
  APP_HOLD_WORD,
  MAIN_APP_PANE_FILE,
  MAIN_LIVE_FILE,
  MAIN_POINTER,
  MAIN_SWITCH_FILE,
  MAIN_SWITCH_MAX_AGE_MS,
  MAIN_TURN_FILE,
  mainSwitchPending,
  noteMainTurnThread,
  raiseMainWake,
} from '../../src/main-wake.ts'
import { folderHash, profileFile, SEAL_HELD, WAITING } from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'
import { takeMainControl } from '../../src/session/sdk-main-control.ts'
import {
  APP_PANE_WAIT_LINE,
  type AppPaneRead,
  type AppPaneSignals,
  appPaneGone,
  SDK_HELD_STOPPED_LINE,
} from '../../src/supervisor/app-pane-main.ts'
import { readSupervisorConfig } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { macMainHost } from '../../src/supervisor/main-mac-host.ts'
import { macMainWiring } from '../../src/supervisor/main-mac-wiring.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import type { AgentEntry } from '../../src/supervisor/takeover.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { startHarness } from '../helpers.ts'
import { cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

// #2078: most tests here build at least one world() (folders, files, a SQLite store) and the table tests build one per case, so a
// busy machine can pass bun's own 5 s, which does not scale. A test that needs longer still gives its own limit.
setDefaultTimeout(t(30_000))

const hostWas = superviseHost.platform
beforeEach(() => {
  superviseHost.platform = 'darwin'
})
const roots: string[] = []
afterEach(() => {
  superviseHost.platform = hostWas
  cleanFakeMainHosts()
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const ID = '11111111-2222-3333-4444-555555555555'

/** What the app writes into sdk-host/ for one folder: the login environment, a fresh seal, and the folder's sandbox profile. */
function appFacts(home: string, agent: string, seal = true) {
  const dir = join(home, 'sdk-host')
  mkdirSync(join(dir, 'sandbox'), { recursive: true })
  const env = join(dir, 'login-env.json')
  writeFileSync(env, JSON.stringify({ HOME: '/home/alex', PATH: '/usr/bin:/bin' }))
  chmodSync(env, 0o600)
  if (seal) writeFileSync(join(dir, 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  const real = realpathSync(agent)
  writeFileSync(
    profileFile(home, folderHash(real)),
    JSON.stringify({ folder: real, sandbox: { enabled: false, from: 'the-app' }, env: {} }),
  )
}

function world(runtime: 'cli' | 'sdk' | undefined, extra: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-mainmac-')))
  roots.push(root)
  const userHome = join(root, 'user')
  // the app's own Talos home (no TALOS_APP_HOME in desktop.json): desktop.json speaks for it
  const home = join(userHome, '.config', 'talos', 'app')
  const agent = join(root, 'agent')
  for (const d of [userHome, home, agent]) mkdirSync(d, { recursive: true })
  const desktop = desktopJsonPath(userHome)
  const writeDesktop = (o: Record<string, unknown>) => {
    mkdirSync(join(userHome, 'Library', 'Application Support', 'Talos'), { recursive: true })
    writeFileSync(desktop, JSON.stringify(o))
  }
  writeDesktop({ ...(runtime ? { main: { runtime } } : {}), ...extra })
  const cfg = {
    agent_dir: agent,
    claude_path: process.execPath,
    args: ['--model', 'sonnet'],
    session: { id: ID, conversation_seen: false },
  }
  const save = () => writeFileSync(join(home, 'supervisor.json'), JSON.stringify(cfg))
  save()
  appFacts(home, agent)
  const history = openHistory(join(home, 'history.sqlite'))
  new WorkerStore(history.db)
  history.close()
  const sdk = fakeSdkQuery({})
  const published: MainStatus[] = []
  const audit: string[] = []
  const hostPane = new FakeHost()
  let now = 100
  const macSdk = macMainHost({ home, audit: (e) => audit.push(e) })
  const deps: MainDeps = {
    host: hostPane,
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: () => {},
    newSessionId: () => ID,
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, userHome),
    loginEnv: () => ({ ...(macSdk.loginEnv() ?? {}), TALOS_APP_HOME: home }),
    resolveClaude: () => process.execPath,
    sessionSaved: () => cfg.session.conversation_seen,
    markConversationSeen: () => {
      cfg.session.conversation_seen = true
      save()
    },
    random: () => 0,
    now: () => now,
    wallMs: () => now * 1000,
    isDir: () => true,
    audit: (e) => audit.push(e),
    publish: (s) => published.push(s),
    macSdk,
  }
  const app = { paneUp: false }
  const runtime_ = () => new MainRuntime(home, deps, sdk.queryFn, undefined, { paneGone: async () => !app.paneUp })
  return {
    root,
    home,
    userHome,
    agent,
    cfg,
    sdk,
    deps,
    app,
    audit,
    published,
    hostPane,
    writeDesktop,
    runtime: runtime_,
    advance: async (m: { tick: () => Promise<void> }, s: number) => {
      now += s
      await m.tick()
    },
  }
}
const last = <T>(a: T[]) => a[a.length - 1] as T

it('starts Main on the SDK with the app’s facts, answers a pointer, and resumes with one session id after a supervisor restart', async () => {
  const w = world('sdk')
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(1)
  const first = w.sdk.last().options
  // the facts: claude's real file, the app's login environment, the app's sandbox block in Main's settings, the folder's real path
  expect(first.pathToClaudeCodeExecutable).toBe(realpathSync(process.execPath))
  expect((first.env as Record<string, string>).PATH).toBe('/usr/bin:/bin')
  expect(first.cwd).toBe(realpathSync(w.agent))
  expect(first.settings).toBe(join(w.home, 'run', 'main-sdk-settings.json'))
  expect(JSON.parse(readFileSync(first.settings as string, 'utf8')).sandbox).toMatchObject({ from: 'the-app' })
  expect(first.sessionId).toBe(ID)
  // the pointer path (D3): a wake pushes the pointer, and the turn marker is there while the turn runs
  raiseMainWake(w.home)
  await main.tick()
  await flush()
  expect(JSON.stringify(w.sdk.last().inputs)).toContain(MAIN_POINTER)
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(true)
  w.sdk.last().assistant('done')
  w.sdk.last().finishTurn()
  await flush()
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(false)
  // the supervisor restarts: parked and resumed with the same id, nothing of ours ran a pane
  main.halt()
  await main.idle()
  const again = w.runtime()
  await again.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(2)
  expect(w.sdk.last().options.resume).toBe(ID)
  expect(w.sdk.last().options.sessionId).toBeUndefined()
  expect(again.status().sessionId).toBe(ID)
  expect(w.hostPane.launches).toHaveLength(0)
  await again.stop()
})

it('on cli a Mac runs no pane and no tmux, and says the app runs it', async () => {
  const w = world('cli')
  const main = w.runtime()
  await main.attachOrStart(true)
  await main.start()
  for (let i = 0; i < 3; i++) await w.advance(main, 5)
  expect(w.hostPane.launches).toHaveLength(0)
  expect(w.hostPane.closed).toBe(0)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status()).toMatchObject({ phase: 'idle', paneRunBy: 'app', note: MAIN_PANE_BY_APP_LINE })
  expect(last(w.published)).toMatchObject({ paneRunBy: 'app', note: 'Main: pane run by the app' })
  expect(w.published).toHaveLength(1) // said once, not at every tick
  await main.stop()
})

it('a phone terminal request on the Mac app’s home leaves the SDK Main running (the app’s pane is not ours to start), and the flip answers native', async () => {
  const w = world('sdk')
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(1)
  // what TerminalFlip.open('main') wrote before this fix: a live lease on Main's terminal
  mkdirSync(join(w.home, 'sdk-host-requests'), { recursive: true })
  writeFileSync(join(w.home, 'sdk-host-requests', '.main-terminal'), JSON.stringify(w.deps.wallMs() + 15 * 60_000))
  for (let i = 0; i < 4; i++) await w.advance(main, 6)
  await flush()
  expect(w.sdk.last().closed).toBe(false)
  expect(w.sdk.children).toHaveLength(1)
  expect(main.status().phase).toBe('running')
  // the flip itself: the app's home answers native and writes no lease
  rmSync(join(w.home, 'sdk-host-requests', '.main-terminal'))
  const flip = new TerminalFlip({
    home: w.home,
    clock: { now: w.deps.wallMs },
    mainSdk: () => true,
    mainPaneIsApps: () => true,
    runtime: () => null,
    setRuntime: () => false,
    audit: () => {},
  })
  expect(flip.open('main')).toBe('native')
  expect(existsSync(join(w.home, 'sdk-host-requests', '.main-terminal'))).toBe(false)
})

it('cli to sdk waits for the app’s pane to be gone, then starts Main with the same id', async () => {
  const w = world('cli')
  w.app.paneUp = true
  const main = w.runtime()
  await main.attachOrStart(true)
  w.writeDesktop({ main: { runtime: 'sdk' } })
  for (let i = 0; i < 3; i++) await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().note).toBe(APP_PANE_WAIT_LINE)
  expect(last(w.published).note).toBe(APP_PANE_WAIT_LINE)
  w.app.paneUp = false
  await w.advance(main, 1)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.sdk.last().options.sessionId ?? w.sdk.last().options.resume).toBe(ID)
  expect(main.status().phase).toBe('running')
  expect(main.status().paneRunBy).toBeUndefined()
  await main.stop()
})

it('an owner stop while Main waits for the app’s pane drops the cut turn, and so does the app’s pane running', async () => {
  const w = world('sdk')
  const turn = join(w.home, MAIN_TURN_FILE)
  const cut = () => {
    mkdirSync(join(w.home, 'run'), { recursive: true })
    writeFileSync(turn, '{}')
  }
  let up = false
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, {
    paneGone: async () => false,
    paneUp: () => up,
  })
  cut()
  await main.attachOrStart(true)
  await w.advance(main, 5)
  expect(existsSync(turn)).toBe(true) // only waiting: the turn is still to be gone on with
  up = true
  await w.advance(main, 5)
  expect(existsSync(turn)).toBe(false)
  up = false
  cut()
  await main.stop()
  expect(existsSync(turn)).toBe(false)
})

it('an owner stop keeps Main off, whatever the runtime says, until a start', async () => {
  const w = world('sdk')
  const main = w.runtime()
  await main.attachOrStart(false)
  for (let i = 0; i < 3; i++) await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(0)
  await main.start()
  expect(w.sdk.children).toHaveLength(1)
  await main.stop()
  for (let i = 0; i < 3; i++) await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.sdk.last().closed).toBe(true)
})

it('#1555: an owner stop that holds an SDK Main off reads as stopped by the owner, never as the app’s pane, so the app can start it', async () => {
  const w = world('sdk')
  const main = w.runtime()
  // the supervisor starts with the owner's stop marker standing (allow false): Main is held off the SDK
  await main.attachOrStart(false)
  for (let i = 0; i < 3; i++) await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(0)
  // the app reads `phase: stopped` as the helper's stop (SdkMainStop.helperStopped) and offers Start; `idle` + paneRunBy hid it
  // paneRunBy stays: the cli side is still the app's, so Main's restart requests stay the app's supervisor's (restart-wiring)
  expect({
    phase: main.status().phase,
    stopReason: main.status().stopReason,
    paneRunBy: main.status().paneRunBy,
  }).toEqual({
    phase: 'stopped',
    stopReason: 'user',
    paneRunBy: 'app',
  })
  expect(main.status().note).toBe(SDK_HELD_STOPPED_LINE)
  expect(last(w.published).phase).toBe('stopped')
  // the owner's runtime choice of the pane is the app's again: then the line says so
  w.writeDesktop({ main: { runtime: 'cli' } })
  await w.advance(main, 5)
  expect(main.status().phase).toBe('idle')
  w.writeDesktop({ main: { runtime: 'sdk' } })
  await w.advance(main, 5)
  expect(main.status().phase).toBe('stopped')
  // the app's Start (supervise start) starts SDK Main
  await main.start()
  expect(w.sdk.children).toHaveLength(1)
  expect(main.status().phase).toBe('running')
  // back to the pane after a start: the app's line again, never the stopped one left from before (Opus R1-2)
  w.writeDesktop({ main: { runtime: 'cli' } })
  for (let i = 0; i < 4; i++) await w.advance(main, 6)
  if (main.status().paneRunBy === 'app') expect(main.status().note).not.toBe(SDK_HELD_STOPPED_LINE)
  await main.stop()
})

it('sdk to cli waits for the turn to end, stops quietly, and the app’s pane gets the same session id back', async () => {
  const w = world('sdk')
  const main = w.runtime()
  await main.attachOrStart(true)
  raiseMainWake(w.home)
  await main.tick()
  await flush()
  w.writeDesktop({ main: { runtime: 'cli' } })
  await w.advance(main, 5)
  expect(w.sdk.last().closed).toBe(false) // a turn is running
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(true)
  w.sdk.last().finishTurn()
  await flush()
  await w.advance(main, 1)
  await w.advance(main, 1)
  expect(w.sdk.last().closed).toBe(true)
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(false)
  expect(main.status()).toMatchObject({ paneRunBy: 'app', note: MAIN_PANE_BY_APP_LINE })
  expect(w.hostPane.launches).toHaveLength(0)
  // the session id in supervisor.json is untouched: the app's pane resumes it
  expect(JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')).session.id).toBe(ID)
  // and back to the SDK: one id again
  w.writeDesktop({ main: { runtime: 'sdk' } })
  await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(2)
  expect(w.sdk.last().options.resume).toBe(ID)
  await main.stop()
})

it('a seal that is not ok holds the start with the app’s reason, and the start goes on once it is', async () => {
  const w = world('sdk')
  rmSync(join(w.home, 'sdk-host', 'seal-ok'))
  mkdirSync(join(w.home, 'sdk-host', 'why'), { recursive: true })
  writeFileSync(join(w.home, 'sdk-host', 'why', '_seal'), 'the app is checking its sandbox')
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().phase).toBe('starting')
  expect(main.status().note).toBe(`${SEAL_HELD} (the app says: the app is checking its sandbox)`)
  expect(w.audit.filter((e) => e === 'main_sdk_hold')).toHaveLength(1)
  const said = w.published.length
  await w.advance(main, 2)
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(0)
  expect(w.published).toHaveLength(said) // asked again, said once
  writeFileSync(join(w.home, 'sdk-host', 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(1)
  expect(main.status()).toMatchObject({ phase: 'running' })
  expect(main.status().note).toBeUndefined()
  await main.stop()
})

it('the app closed (stale flag, no reason): Main is held in plain words, goes on by itself once the flag is fresh, and an owner stop stays stopped (#1468)', async () => {
  const w = world('sdk')
  const seal = join(w.home, 'sdk-host', 'seal-ok')
  const fresh = () => writeFileSync(seal, `ok ${Math.floor(Date.now() / 1000)}\n`)
  writeFileSync(seal, `ok ${Math.floor(Date.now() / 1000) - 600}\n`) // 10 minutes old: the app is closed
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().phase).toBe('starting')
  expect(main.status().note).toBe('waiting for the Talos app to open')
  await w.advance(main, 2)
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(0)
  fresh() // the app opens and rewrites the flag; nobody presses Restart
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(1)
  expect(main.status()).toMatchObject({ phase: 'running' })
  expect(main.status().note).toBeUndefined()
  await main.stop()
  // an owner stop in force: the flag coming back starts nothing
  rmSync(seal)
  const again = w.runtime()
  await again.attachOrStart(true)
  expect(again.status().note).toBe('waiting for the Talos app to open')
  await again.stop()
  const children = w.sdk.children.length
  fresh()
  for (let i = 0; i < 3; i++) await w.advance(again, 5)
  expect(w.sdk.children).toHaveLength(children)
})

it('a folder the app has not prepared, or refuses, holds the start with the app’s words', async () => {
  const w = world('sdk')
  const real = realpathSync(w.agent)
  const file = profileFile(w.home, folderHash(real))
  const good = readFileSync(file, 'utf8')
  // not prepared yet: the bridge asks the app for it, and says what it waits for
  rmSync(file)
  mkdirSync(join(w.home, 'sdk-host', 'why'), { recursive: true })
  writeFileSync(join(w.home, 'sdk-host', 'why', folderHash(real)), 'the folder is being checked')
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().note).toBe(`${WAITING} (the app says: the folder is being checked)`)
  expect(existsSync(join(w.home, 'sdk-host-requests', `${folderHash(real)}.json`))).toBe(true)
  // refused: the app's block says the sandbox is on while config.json says it is off
  writeFileSync(file, JSON.stringify({ ...JSON.parse(good), sandbox: { enabled: true } }))
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().note).toContain('disagree')
  expect(main.status().phase).toBe('starting')
  // agreed: it starts
  writeFileSync(file, good)
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(1)
  await main.stop()
})

it('a held start is dropped when the owner now wants cli', async () => {
  const w = world('sdk')
  rmSync(join(w.home, 'sdk-host', 'seal-ok'))
  const main = w.runtime()
  await main.attachOrStart(true)
  w.writeDesktop({ main: { runtime: 'cli' } })
  await w.advance(main, 2)
  await w.advance(main, 2)
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status()).toMatchObject({ paneRunBy: 'app' })
  writeFileSync(join(w.home, 'sdk-host', 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(0) // the seal coming back starts nothing for a cli Main
})

// ---- the app's pane signals ----------------------------------------------------------------------------------------------------

const NOW = 1_800_000_000_000
type Pane = AppPaneRead
const signals = (
  o: Partial<{
    hold: number | null
    lock: boolean | undefined
    bridge: boolean
    pane: Pane
    claude: boolean | undefined
  }>,
): AppPaneSignals => ({
  hold: () => (o.hold === null || o.hold === undefined ? null : { at: o.hold }),
  lock: async () => ('lock' in o ? o.lock : false),
  bridgeAlive: () => o.bridge ?? false,
  pane: () => o.pane ?? { kind: 'absent' },
  mainClaudeUp: async () => ('claude' in o ? o.claude : false),
  now: () => NOW,
})
const sdkPane: Pane = { kind: 'ok', active: 'sdk', panePid: 0 }

it('the app’s pane is gone when the app says so (sdk, no pane pid) and no bridge or hold stands', async () => {
  expect(await appPaneGone(signals({ pane: sdkPane, lock: true }))).toBe(true)
  expect(await appPaneGone(signals({ pane: { kind: 'ok', active: 'cli', panePid: 0 }, lock: true }))).toBe(false)
  expect(await appPaneGone(signals({ pane: { kind: 'ok', active: 'sdk', panePid: 4242 }, lock: true }))).toBe(false)
  // a bridge that is up is the pane's, whatever the app's file says (an app that quit with tmux left its pane running)
  expect(await appPaneGone(signals({ pane: sdkPane, bridge: true, lock: false }))).toBe(false)
  // the app's hold, with its lock behind it, is a pane that is stopping; the lock gone, the file is a left one
  expect(await appPaneGone(signals({ pane: sdkPane, hold: NOW - 1000, lock: true }))).toBe(false)
  expect(await appPaneGone(signals({ pane: sdkPane, hold: NOW - 1000, lock: undefined }))).toBe(false)
  expect(await appPaneGone(signals({ pane: sdkPane, hold: NOW - 1000, lock: false }))).toBe(true)
  // a locked hold counts up to 15 minutes (the app rewrites it every 30 s), an unlocked-unknown one only to the old bound
  expect(await appPaneGone(signals({ pane: sdkPane, hold: NOW - 5 * 60_000, lock: true }))).toBe(false)
  expect(await appPaneGone(signals({ pane: sdkPane, hold: NOW - APP_HOLD_LOCKED_MAX_AGE_MS - 1, lock: true }))).toBe(
    true,
  )
  expect(await appPaneGone(signals({ pane: sdkPane, hold: NOW - MAIN_SWITCH_MAX_AGE_MS - 1, lock: undefined }))).toBe(
    true,
  )
})

it('with the app running and no word from it, the pane is not gone; with the app not running, Main’s own claude decides', async () => {
  // no bridge and no hold used to read as "gone": an app that runs and has said nothing is not that
  expect(await appPaneGone(signals({ lock: true }))).toBe(false)
  expect(await appPaneGone(signals({ lock: undefined }))).toBe(false)
  expect(await appPaneGone(signals({ lock: true, claude: false }))).toBe(false)
  // the app is not running: no claude for Main's session id, then gone; a claude for it, or no way to tell, not
  expect(await appPaneGone(signals({ lock: false, claude: false }))).toBe(true)
  expect(await appPaneGone(signals({ lock: false, claude: true }))).toBe(false)
  expect(await appPaneGone(signals({ lock: false, claude: undefined }))).toBe(false)
  // a file that went stale is the same as none
  expect(await appPaneGone(signals({ lock: true, pane: { kind: 'absent' } }))).toBe(false)
  // one dated ahead is not trusted: not gone, even with the app not running
  expect(await appPaneGone(signals({ lock: false, claude: false, pane: { kind: 'future' } }))).toBe(false)
})

it('the bridge holds Main’s inbound for the app’s own hold on a Mac, while it is fresh', () => {
  const w = world('cli')
  mkdirSync(join(w.home, 'run'), { recursive: true })
  writeFileSync(join(w.home, MAIN_SWITCH_FILE), APP_HOLD_WORD)
  expect(mainSwitchPending(w.home, Date.now(), true)).toBe(true)
  expect(mainSwitchPending(w.home, Date.now() + MAIN_SWITCH_MAX_AGE_MS + 5000, true)).toBe(false)
  expect(mainSwitchPending(w.home, Date.now(), false)).toBe(false) // the word means nothing off a Mac
  writeFileSync(join(w.home, MAIN_SWITCH_FILE), 'queue and more')
  expect(mainSwitchPending(w.home, Date.now(), true)).toBe(false)
})

// ---- fix 1 of the review: the two signal files, the holds, the runtime table, the refusing pane host ---------------------------

const spawned: Array<ReturnType<typeof Bun.spawn>> = []
afterEach(() => {
  for (const c of spawned.splice(0)) {
    try {
      process.kill(-c.pid, 'SIGKILL') // its own group: the pid, never a name
    } catch {
      // already gone
    }
  }
})
/** A real process that ps names as a bridge (its command has the bridge's entry), and the bridge.pid that points at it. */
function liveBridge(home: string) {
  const args = ['sh', '-c', 'sleep 30; true', 'apps/bridge/src/server.ts']
  const { env } = bridgeChildEnv(args, { TALOS_TEST_ROOT: home })
  const c = Bun.spawn(args, { detached: true, env })
  spawned.push(c)
  // ps names a just-spawned child "(sh)" until it has exec'd: wait for the real command line (a readiness wait, not a speed check)
  let info = psInfo(c.pid)
  for (let i = 0; i < 200 && !info?.command?.includes('apps/bridge/src/server.ts'); i++) {
    Bun.sleepSync(10)
    info = psInfo(c.pid)
  }
  expect(info?.command).toContain('apps/bridge/src/server.ts')
  writeFileSync(join(home, 'bridge.pid'), JSON.stringify({ pid: c.pid, started_at: info?.lstart, instance: 'x' }))
  return c.pid
}
/** The app's agent lock held for real (an exclusive flock on another descriptor), as the app holds it while it runs. */
function holdAppLock(userHome: string) {
  const path = agentLockPath(userHome)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '')
  const fd = openSync(path, 'r')
  const lib = dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  })
  expect(lib.symbols.flock(fd, 2 | 4)).toBe(0)
  locks.push(() => {
    lib.symbols.flock(fd, 8)
    closeSync(fd)
    lib.close()
  })
  return releaseLocks
}
const locks: Array<() => void> = []
function releaseLocks() {
  for (const f of locks.splice(0)) f()
}
afterEach(releaseLocks)

/** A Mac world whose Main's bridge uses a Talos home other than the supervisor's (supervisor.json env), with the real wiring cli.ts builds. */
function appWorld() {
  const w = world('sdk')
  const app = join(w.root, 'bridge-home')
  mkdirSync(join(app, 'run'), { recursive: true })
  writeFileSync(join(w.home, 'supervisor.json'), JSON.stringify({ ...w.cfg, env: { TALOS_APP_HOME: app } }))
  const agents: { list: AgentEntry[] | null } = { list: [] }
  const wiring = macMainWiring(
    w.home,
    w.userHome,
    (e) => w.audit.push(e),
    async () => agents.list,
  )
  const paneFile = (o: Record<string, unknown> = {}, where = app) =>
    writeFileSync(join(where, MAIN_APP_PANE_FILE), JSON.stringify({ active: 'sdk', pane_pid: 0, at: Date.now(), ...o }))
  return { w, app, agents, wiring, paneFile }
}

it('real signals: the pane file is read in the bridge’s home (supervisor.json’s TALOS_APP_HOME), and says gone only for sdk with no pane pid', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  holdAppLock(w.userHome)
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ env: { TALOS_APP_HOME: app } })
  // the file sits in the supervisor's own home, not the bridge's: it says nothing there
  mkdirSync(join(w.home, 'run'), { recursive: true })
  paneFile({}, w.home)
  expect(await wiring.paneGone()).toBe(false)
  paneFile({ active: 'cli', pane_pid: 4242 })
  expect(await wiring.paneGone()).toBe(false)
  paneFile({ active: 'sdk', pane_pid: 4242 })
  expect(await wiring.paneGone()).toBe(false)
  paneFile({ active: 'cli', pane_pid: 0 })
  expect(await wiring.paneGone()).toBe(false)
  paneFile()
  expect(await wiring.paneGone()).toBe(true)
  paneFile({ at: Date.now() - 200_000 }) // stale with the app running: it has said nothing
  expect(await wiring.paneGone()).toBe(false)
})

// ---- run/main-sdk-live (the supervisor's) ---------------------------------------------------------------------------------------

/** A query function that also makes the real SDK's spawn hook run, so the host has a child's pid (a sleep it can reap). */
const spawning =
  (w: ReturnType<typeof world>): SdkQueryFn =>
  (o) => {
    o.options?.spawnClaudeCodeProcess?.({
      command: 'sleep',
      args: ['30'],
      env: {},
      signal: new AbortController().signal,
    })
    return w.sdk.queryFn(o)
  }

// ---- the holds ------------------------------------------------------------------------------------------------------------------

// skip: the bridge reads the app's lock path from the real home, which only a Mac has
it.skipIf(process.platform !== 'darwin')(
  'the bridge reads the app’s real lock for the hold: an old hold with the lock held queues the message',
  async () => {
    const w = world('cli')
    mkdirSync(join(w.home, 'run'), { recursive: true })
    const file = join(w.home, MAIN_SWITCH_FILE)
    writeFileSync(file, APP_HOLD_WORD)
    const old = new Date(Date.now() - 5 * 60_000)
    utimesSync(file, old, old)
    const homeWas = process.env.HOME
    process.env.HOME = w.userHome // the app's lock is under the user's home
    const h = openHistory(join(w.home, 'history.sqlite'))
    try {
      const channel: string[] = []
      const emit = mainEmitter(
        {
          mode: 'live',
          env: {},
          store: h,
          paths: { home: w.home },
          clock: { now: Date.now },
          log: { warn: () => {} },
        } as never,
        async (n) => {
          channel.push(n.content)
        },
      )
      const msg = { content: 'hello', meta: { thread_id: 't', kind: 'text', message_id: '1' } }
      await emit(msg)
      expect(channel).toEqual(['hello']) // no lock: the left hold does not count
      holdAppLock(w.userHome)
      await emit({ ...msg, meta: { ...msg.meta, message_id: '2' }, content: 'again' })
      expect(channel).toEqual(['hello']) // the lock is held: queued behind the hold
    } finally {
      if (homeWas === undefined) delete process.env.HOME
      else process.env.HOME = homeWas
      h.close()
    }
  },
)

// ---- Main's runtime on a Mac: the table the app's Swift reads too -----------------------------------------------------------------

// ---- no run/main-state under the app's pane; the refusing pane host --------------------------------------------------------------

// ---- fix 2 of the review: two Mains while the SDK restarts or starts ---------------------------------------------------------

it('a crash, then a switch to cli during the backoff: the SDK is not started again', async () => {
  const w = world('sdk')
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(1)
  w.sdk.last().exit(1)
  await flush()
  expect(main.status().phase).toBe('waiting_to_restart')
  w.writeDesktop({ main: { runtime: 'cli' } })
  for (let i = 0; i < 4; i++) await w.advance(main, 10)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.audit).not.toContain('main_sdk_restart')
  expect(main.status()).toMatchObject({ paneRunBy: 'app' })
  await main.stop()
})

it('a cold start that waits on the takeover check does not spawn when the app’s pane file turns cli meanwhile', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  holdAppLock(w.userHome)
  paneFile()
  let release: () => void = () => {}
  const waited = new Promise<void>((r) => {
    release = r
  })
  w.deps.takeover = async () => {
    await waited
    return []
  }
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: wiring.paneGone })
  const starting = main.attachOrStart(true)
  await flush()
  paneFile({ active: 'cli', pane_pid: 4242 })
  release()
  await starting
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().phase).toBe('starting')
  expect(main.status().note).toBeTruthy()
  // the pane goes away again: the start goes on
  paneFile()
  await w.advance(main, 5)
  await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(1)
  expect(app).toBeTruthy()
  await main.stop()
})

it('runs a signed phone Compact at idle and Stop only on the displayed SDK Main turn', async () => {
  const w = world('sdk')
  w.deps.wallMs = Date.now
  const host = new MainSdkHost(w.deps, w.home, spawning(w), async (pid) => {
    process.kill(pid, 'SIGKILL')
    return 'gone'
  })
  const h = await startHarness({ home: w.home, env: { TALOS_APP_MAIN_RUNTIME: 'sdk' } })
  const requestPath = join(w.home, 'sdk-host-requests', '.main-control')
  const applyRequest = async () => {
    await waitFor(() => existsSync(requestPath), undefined, 'verified Main request')
    await host.tick()
  }
  const tickBridge = setInterval(() => h.bridge.optionCTick(), 10)
  try {
    await host.start()
    const child = w.sdk.last()
    const control = async (fields: Record<string, unknown>) => {
      const f = await h.app.sendSessionControl('general', fields)
      return f.control_id
    }
    const result = (id: unknown) =>
      h.app.expectFrame('session.control.result', (f) => f.control_id === id, { answerTo: id as string })
    const compact = await control({ action: 'compact', args: 'keep decisions' })
    await applyRequest()
    expect(await result(compact)).toMatchObject({ ok: true })
    expect(JSON.stringify(child.inputs)).toContain('/compact keep decisions')
    h.bridge.optionCTick()
    const busy = await h.app.expectFrame('session.state', (f) => f.state.busy === true && !!f.state.turn_id)
    const wrong = await control({ action: 'stop', turn_id: 'previous-turn' })
    expect(await result(wrong)).toMatchObject({ ok: false, code: 'turn_mismatch' })
    expect(child.interrupts).toBe(0)
    const late = await control({ action: 'stop', turn_id: busy.state.turn_id })
    await waitFor(() => existsSync(requestPath), undefined, 'stop awaiting the supervisor')
    child.finishTurn()
    await new Promise<void>((r) => setImmediate(r))
    raiseMainWake(w.home)
    await host.tick()
    expect(await result(late)).toMatchObject({ ok: false, code: 'turn_mismatch' })
    expect(child.interrupts).toBe(0)
    const next = await h.app.expectFrame(
      'session.state',
      (f) => f.state.busy === true && f.state.turn_id !== busy.state.turn_id,
    )
    const stop = await control({ action: 'stop', turn_id: next.state.turn_id })
    await applyRequest()
    expect(await result(stop)).toMatchObject({ ok: true })
    expect(child.interrupts).toBe(1)
    expect(child.closed).toBe(false)
  } finally {
    clearInterval(tickBridge)
    await host.stop({ quiet: true })
    await h.stop()
  }
})

// ---- the supervisor's own bridge is not the app's pane ------------------------------------------------------------------------

it('Main on the SDK launches past the second pane check when the only live bridge is the one its own MainBridge spawned', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  holdAppLock(w.userHome)
  paneFile()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: wiring.paneGone })
  // MainBridge.attach spawns the stdio bridge, which writes bridge.pid: stand in for it with a real process ps names as a bridge
  const sdk = (
    main as unknown as {
      sdk: { bridge: { attach: (o: Record<string, unknown>) => Promise<void>; owns: (p: number) => boolean } }
    }
  ).sdk
  let spawnedPid = 0
  sdk.bridge.attach = async (options) => {
    spawnedPid = liveBridge(app)
    // as the real attach ends: Main's talos-app server is the in-process one the bridge fronts (the second check keys on this)
    options.mcpServers = { 'talos-app': { type: 'sdk', name: 'talos-app', instance: {} } }
  }
  sdk.bridge.owns = (p) => p === spawnedPid
  await main.attachOrStart(true)
  expect(spawnedPid).toBeGreaterThan(1)
  expect(w.sdk.children).toHaveLength(1)
  expect(main.status().note).not.toBe(APP_PANE_WAIT_LINE)
  await main.stop()
})

// ---- SDK Main's background tasks in the Your agent sheet (#1788): the host's file, the bridge's held snapshot, the signed Stop ----------

const bgShell = { task_id: 'bg1', task_type: 'local_bash', description: 'sleep 600' }

/** A host on a fake SDK, a real bridge beside it (a relay that passes `session.agents` on), and one background shell the SDK says is live. */
async function agentsUp(sdk?: ReturnType<typeof fakeSdkQuery>, withShell = true) {
  const w = world('sdk')
  if (sdk) w.sdk = sdk
  let wall = Date.now() - 3000
  let mono = 100 // seconds, the host's monotonic clock: the file's throttle reads it, never the wall
  w.deps.wallMs = () => wall
  w.deps.now = () => mono
  const host = new MainSdkHost(w.deps, w.home, spawning(w), async (pid) => {
    process.kill(pid, 'SIGKILL')
    return 'gone'
  })
  const h = await startHarness({
    home: w.home,
    env: { TALOS_APP_MAIN_RUNTIME: 'sdk' },
    relay: { relayFeatures: [AGENTS_FEATURE, SESSION_TURN_THREAD_FEATURE] },
  })
  const tickBridge = setInterval(() => h.bridge.optionCTick(), 10)
  await host.start()
  const child = w.sdk.last()
  child.say({ type: 'system', subtype: 'init', session_id: child.sessionId })
  await flush()
  const step = async (msg: Record<string, unknown>) => {
    wall += 3000
    mono += 3 // past the file's 2 s write throttle, and inside every freshness window
    child.say({ type: 'system', session_id: child.sessionId, ...msg })
    await flush()
  }
  if (withShell) {
    await step({ subtype: 'background_tasks_changed', tasks: [bgShell] })
    await waitFor(() => h.bridge.ctx.mod.liveMainAgents()?.rows.length === 1, 3000, 'the bridge holds the shell')
  }
  const requestPath = join(w.home, 'sdk-host-requests', '.main-control')
  const stopFrame = (agent_id: string) =>
    h.app.sendSessionControl('general', { action: 'agent_stop', agent_id }).then((f) => f.control_id as string)
  const result = (id: string) =>
    h.app.expectFrame('session.control.result', (f) => f.control_id === id, { answerTo: id })
  return {
    w,
    host,
    h,
    child,
    step,
    requestPath,
    stopFrame,
    result,
    wallNow: () => wall,
    setWall: (ms: number) => {
      wall = ms
    },
    down: async () => {
      clearInterval(tickBridge)
      await host.stop({ quiet: true })
      await h.stop()
    },
  }
}

it('agent_stop on SDK Main is refused for an id not in the held snapshot', async () => {
  const u = await agentsUp()
  try {
    for (const id of ['nope', 'x'.repeat(80)]) {
      const r = await u.result(await u.stopFrame(id))
      expect(r).toMatchObject({ ok: false, code: 'agent_not_found' })
    }
    expect(existsSync(u.requestPath)).toBe(false) // never handed to the host
    expect(u.child.stoppedTasks).toEqual([])
    // an ended row is not stoppable either
    await u.step({ subtype: 'task_notification', task_id: 'bg1', status: 'completed' })
    await waitFor(() => u.h.bridge.ctx.mod.liveMainAgents()?.rows[0]?.status === 'completed', 3000, 'row ended')
    expect(await u.result(await u.stopFrame('bg1'))).toMatchObject({ ok: false, code: 'agent_not_found' })
    expect(u.child.stoppedTasks).toEqual([])
  } finally {
    await u.down()
  }
})

it('takeMainControl runs stopTask for agent_stop after the owner signature checks', async () => {
  const u = await agentsUp()
  try {
    const id = await u.stopFrame('bg1')
    await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
    await u.host.tick()
    expect(await u.result(id)).toMatchObject({ ok: true, text: 'Stopping.' })
    expect(u.child.stoppedTasks).toEqual(['bg1'])
    expect(u.child.interrupts).toBe(0) // the turn is not touched
    expect(existsSync(u.requestPath)).toBe(false)
    // the row only ends when the SDK says so
    expect(u.h.bridge.ctx.mod.liveMainAgents()?.rows[0]?.status).toBe('running')
  } finally {
    await u.down()
  }
})

type Up = Awaited<ReturnType<typeof agentsUp>>
const liveEpoch = (u: Up) =>
  (JSON.parse(readFileSync(join(u.w.home, MAIN_LIVE_FILE), 'utf8')) as { epoch: string }).epoch
const SESSION_ID = '11111111-2222-3333-4444-555555555555' // the fake child's session
const STOP_AGAIN = 'Background tasks still running · tap Stop again to stop them'

/** A turn Stop on the host agentsUp built: wakes Main, waits for the busy state of the NEW turn, taps Stop on that turn. */
async function stopTurn(u: Up) {
  const idle = liveEpoch(u)
  raiseMainWake(u.w.home)
  await u.host.tick()
  u.h.bridge.optionCTick()
  const busy = await u.h.app.expectFrame('session.state', (f) => f.state.busy === true && f.state.turn_id !== idle)
  const f = await u.h.app.sendSessionControl('general', { action: 'stop', turn_id: busy.state.turn_id })
  await waitFor(() => existsSync(u.requestPath), 3000, 'the stop request')
  await u.host.tick()
  return u.result(f.control_id as string)
}

/** The idle Stop: the state shows Main idle with `stop` listed; the app sends a signed stop naming the session id. */
async function idleStop(u: Up, afterEpoch?: string, turnId?: string) {
  u.h.bridge.optionCTick()
  const shown = await u.h.app.expectFrame(
    'session.state',
    (f) =>
      f.state.busy !== true &&
      f.state.capabilities.includes('stop') &&
      (afterEpoch === undefined || liveEpoch(u) !== afterEpoch),
  )
  expect(shown.state.turn_id).toBeUndefined() // idle: nothing reads it as a running turn
  const f = await u.h.app.sendSessionControl('general', { action: 'stop', turn_id: turnId ?? shown.state.session_id })
  return { shown, id: f.control_id as string }
}

it('a turn Stop says background tasks still run when one does, and the next Stop (Main idle) stops them', async () => {
  const u = await agentsUp()
  try {
    const first = await stopTurn(u)
    expect(first).toMatchObject({ ok: true, text: STOP_AGAIN })
    expect(u.child.interrupts).toBe(1)
    expect(u.child.stoppedTasks).toEqual([]) // a turn Stop leaves the task running
    const turnEpoch = liveEpoch(u)
    u.child.finishTurn() // the interrupted turn ends: Main is idle again, the task still runs
    await u.host.tick()
    const { id, shown } = await idleStop(u, turnEpoch)
    expect(shown.state).toMatchObject({ busy: false, capabilities: ['compact', 'stop'] })
    await waitFor(() => existsSync(u.requestPath), 3000, 'the idle stop request')
    await u.host.tick()
    expect(await u.result(id)).toMatchObject({ ok: true, text: 'Stopped 1 background task.' })
    expect(u.child.stoppedTasks).toEqual(['bg1'])
    expect(u.child.interrupts).toBe(1) // no turn was running: nothing was interrupted
  } finally {
    await u.down()
  }
})

it(
  'an idle Stop that is unsigned or tampered, or whose idle epoch moved, stops nothing',
  async () => {
    const cases: Record<string, (req: { epoch: string; frame: Record<string, unknown> }) => void> = {
      unsigned: (req) => {
        delete req.frame.osig
      },
      'another turn id': (req) => {
        req.frame.turn_id = 'some-other-epoch'
      },
      'an agent id added': (req) => {
        req.frame.agent_id = 'bg1'
      },
    }
    for (const [name, tamper] of Object.entries(cases)) {
      const u = await agentsUp()
      try {
        const { id } = await idleStop(u)
        await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
        const req = JSON.parse(readFileSync(u.requestPath, 'utf8')) as { epoch: string; frame: Record<string, unknown> }
        tamper(req)
        writeFileSync(u.requestPath, JSON.stringify(req))
        const asked: number[] = []
        await takeMainControl(
          u.w.home,
          Date.now,
          () => ({ epoch: req.epoch, busy: false, session: SESSION_ID, tasks: true }),
          async () => {},
          () => false,
          async () => true,
          undefined,
          undefined,
          async () => {
            asked.push(1)
            return { stopped: 1, failed: 0 }
          },
        )
        expect(asked, name).toEqual([])
        expect(u.child.stoppedTasks, name).toEqual([])
        expect(u.h.bridge.ctx.store.kvGet(`ctd:${id}`), name).toBe(`main:${req.epoch}`)
      } finally {
        await u.down()
      }
    }
    // a good signature, but a turn began (a new epoch) before the host took it
    const u = await agentsUp()
    try {
      const { id } = await idleStop(u)
      await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
      const asked: number[] = []
      await takeMainControl(
        u.w.home,
        Date.now,
        () => ({ epoch: 'a-newer-epoch', busy: true, session: SESSION_ID, tasks: true }),
        async () => {},
        () => false,
        async () => true,
        undefined,
        undefined,
        async () => {
          asked.push(1)
          return { stopped: 1, failed: 0 }
        },
      )
      expect(asked).toEqual([])
      expect(JSON.parse(u.h.bridge.ctx.store.kvGet(`ctd:${id}`) ?? '')).toMatchObject({
        ok: false,
        code: 'turn_mismatch',
      })
    } finally {
      await u.down()
    }
    // and Main having no live task by the time the host looks: the host's own flag decides, the stop is refused
    const v = await agentsUp()
    try {
      const { id } = await idleStop(v)
      await waitFor(() => existsSync(v.requestPath), 3000, 'the request file')
      const epoch = (JSON.parse(readFileSync(v.requestPath, 'utf8')) as { epoch: string }).epoch
      await takeMainControl(
        v.w.home,
        Date.now,
        () => ({ epoch, busy: false, session: SESSION_ID, tasks: false }),
        async () => {},
        () => false,
      )
      expect(JSON.parse(v.h.bridge.ctx.store.kvGet(`ctd:${id}`) ?? '')).toMatchObject({
        ok: false,
        code: 'turn_mismatch',
      })
    } finally {
      await v.down()
    }
  },
  t(90_000),
)

it(
  'an idle Stop naming another session is refused, a replayed one runs nothing twice, and one taken by a host in another session stops nothing',
  async () => {
    const u = await agentsUp()
    try {
      // wrong session id: the bridge refuses it, no request is written
      const wrong = await idleStop(u, undefined, 'not-the-session')
      expect(await u.result(wrong.id)).toMatchObject({ ok: false, code: 'turn_mismatch' })
      expect(existsSync(u.requestPath)).toBe(false)
      expect(u.child.stoppedTasks).toEqual([])
      // a good one runs, once
      const { id } = await idleStop(u)
      await waitFor(() => existsSync(u.requestPath), 3000, 'the idle stop request')
      const saved = readFileSync(u.requestPath, 'utf8')
      await u.host.tick()
      expect(await u.result(id)).toMatchObject({ ok: true, text: 'Stopped 1 background task.' })
      expect(u.child.stoppedTasks).toEqual(['bg1'])
      // the same signed frame put back (a replay): the control id is already taken, nothing runs
      writeFileSync(u.requestPath, saved)
      await u.host.tick()
      await u.host.tick()
      expect(u.child.stoppedTasks).toEqual(['bg1'])
    } finally {
      await u.down()
    }
    // the host's own recheck: its session is not the one the frame names
    const v = await agentsUp()
    try {
      const { id } = await idleStop(v)
      await waitFor(() => existsSync(v.requestPath), 3000, 'the request file')
      const epoch = (JSON.parse(readFileSync(v.requestPath, 'utf8')) as { epoch: string }).epoch
      let asked = 0
      await takeMainControl(
        v.w.home,
        Date.now,
        () => ({ epoch, busy: false, session: 'another-session', tasks: true }),
        async () => {},
        () => false,
        async () => true,
        undefined,
        undefined,
        async () => {
          asked++
          return { stopped: 1, failed: 0 }
        },
      )
      expect(asked).toBe(0)
      expect(JSON.parse(v.h.bridge.ctx.store.kvGet(`ctd:${id}`) ?? '')).toMatchObject({ code: 'turn_mismatch' })
    } finally {
      await v.down()
    }
  },
  t(60_000),
)

it(
  'takeMainControl refuses an unsigned or tampered agent_stop, and one whose turn moved after verification',
  async () => {
    const cases: Record<string, (req: { frame: Record<string, unknown> }) => void> = {
      unsigned: (req) => {
        delete req.frame.osig
      },
      'another agent id': (req) => {
        req.frame.agent_id = 'bg2'
      },
      'another action': (req) => {
        req.frame.action = 'stop'
      },
      'another device': (req) => {
        req.frame.device_id = 'd_aaaaaaaaaaaaaaaaaaaa'
      },
    }
    for (const [name, tamper] of Object.entries(cases)) {
      const u = await agentsUp()
      try {
        const id = await u.stopFrame('bg1')
        await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
        const req = JSON.parse(readFileSync(u.requestPath, 'utf8')) as { epoch: string; frame: Record<string, unknown> }
        tamper(req)
        writeFileSync(u.requestPath, JSON.stringify(req))
        const asked: string[] = []
        await takeMainControl(
          u.w.home,
          Date.now,
          () => ({ epoch: req.epoch, busy: false }),
          async () => {},
          () => false,
          async (task) => {
            asked.push(task)
            return true
          },
        )
        expect(asked, name).toEqual([])
        expect(u.child.stoppedTasks, name).toEqual([])
        expect(existsSync(u.requestPath), name).toBe(false) // consumed: one try
        expect(u.h.bridge.ctx.store.kvGet(`ctd:${id}`), name).toBe(`main:${req.epoch}`) // never marked running, no result
      } finally {
        await u.down()
      }
    }
    // a good signature, but Main's turn changed while the signature was being checked: nothing is stopped
    const u = await agentsUp()
    try {
      const id = await u.stopFrame('bg1')
      await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
      const epoch = (JSON.parse(readFileSync(u.requestPath, 'utf8')) as { epoch: string }).epoch
      const asked: string[] = []
      await takeMainControl(
        u.w.home,
        Date.now,
        () => ({ epoch: 'a-newer-epoch', busy: false }),
        async () => {},
        () => false,
        async (task) => {
          asked.push(task)
          return true
        },
      )
      expect(asked).toEqual([])
      expect(JSON.parse(u.h.bridge.ctx.store.kvGet(`ctd:${id}`) ?? '')).toMatchObject({
        ok: false,
        code: 'turn_mismatch',
      })
      expect(epoch).not.toBe('a-newer-epoch')
    } finally {
      await u.down()
    }
  },
  t(60_000),
)

// ---- a command Main moved to the background keeps the chat busy until it ends (#1660) --------------------------------------------------

const MOVED_SLEEP = {
  task_id: 'toolu_sleep',
  tool_use_id: 'toolu_sleep',
  task_type: 'local_bash',
  description: 'sleep 60',
}
const DEV_SERVER = { task_id: 'dev1', tool_use_id: 'toolu_dev', task_type: 'local_bash', description: 'npm run dev' }
const levelOf = (...tasks: Array<{ task_id: string; task_type: string; description: string }>) => ({
  subtype: 'background_tasks_changed',
  tasks,
})

/**
 * The owner writes to Main while a long foreground command runs (`sleep 60`, started in a turn that answers thread `general`); a dev server
 * the agent started itself runs beside it. A newer message makes the host move the command after 3 s; the turn ends with both read.
 */
async function movedAndTurnOver(u: Up) {
  raiseMainWake(u.w.home)
  await u.host.tick() // the first message: a turn
  u.child.say({
    type: 'assistant',
    parent_tool_use_id: null,
    uuid: crypto.randomUUID(),
    message: {
      id: 'msg_1',
      content: [{ type: 'tool_use', id: 'toolu_sleep', name: 'Bash', input: { command: 'sleep 60' } }],
    },
  } as never)
  await u.step({ subtype: 'task_started', ...MOVED_SLEEP, is_backgrounded: false })
  await u.step({ subtype: 'task_started', ...DEV_SERVER, is_backgrounded: true })
  await u.step(levelOf(DEV_SERVER))
  noteMainTurnThread(u.w.home, 'general') // read_inbound handed Main the message of this thread
  raiseMainWake(u.w.home) // a newer message while the command runs: the host moves it after 3 s
  await u.host.tick()
  await new Promise((r) => setTimeout(r, t(3_300))) // the host's own timer, on the real clock
  expect(u.child.moves).toEqual(['toolu_sleep'])
  await u.step(levelOf(MOVED_SLEEP, DEV_SERVER)) // the CLI lists the moved command beside the dev server
  u.setWall(Date.now())
  u.child.finishTurn() // Main answered: the turn is over, the command goes on
  await flush()
  await u.host.tick()
}
/** A step with the host's wall clock set to now: many steps run it ahead of the bridge's, which then calls the live file a future stamp. */
const stepNow = (u: Up, msg: Record<string, unknown>) => {
  u.setWall(Date.now() - 3000)
  return u.step(msg)
}
const liveOf = (u: Up) => JSON.parse(readFileSync(join(u.w.home, MAIN_LIVE_FILE), 'utf8')) as Record<string, unknown>
const movedState = (u: Up) => {
  const want = `moved:${liveOf(u).epoch as string}` // the state of NOW: an earlier frame of an older epoch does not count
  u.h.bridge.optionCTick()
  return u.h.app.expectFrame('session.state', (f) => f.state.busy === true && f.state.turn_id === want)
}

it(
  'Stop on the moved command ends it and nothing else; the answer is true, and a second one says it already ended',
  async () => {
    const u = await agentsUp(undefined, false)
    try {
      await movedAndTurnOver(u)
      const shown = await movedState(u)
      const f = await u.h.app.sendSessionControl('general', { action: 'stop', turn_id: shown.state.turn_id })
      await waitFor(() => existsSync(u.requestPath), 3000, 'the stop request')
      await u.host.tick()
      expect(await u.result(f.control_id as string)).toMatchObject({ ok: true, text: 'Stopped 1 background task.' })
      expect(u.child.stoppedTasks).toEqual(['toolu_sleep']) // the dev server the agent started survives
      u.child.endBackground('toolu_sleep') // the CLI reports it ended
      await stepNow(u, levelOf(DEV_SERVER))
      await u.host.tick()
      // the command has ended: the old id is refused at the bridge, which now shows Main idle, and nothing is stopped
      const again = await u.h.app.sendSessionControl('general', { action: 'stop', turn_id: shown.state.turn_id })
      expect(await u.result(again.control_id as string)).toMatchObject({ ok: false, code: 'turn_mismatch' })
      expect(u.child.stoppedTasks).toEqual(['toolu_sleep'])
    } finally {
      await u.down()
    }
  },
  t(40_000),
)
