// Main on a Mac (#238): the supervisor hosts Main on the SDK with the app's facts, and runs nothing for Main on `cli` (the app's pane).
// A fake SDK, a fake pty host that must stay unused, and a fake of the app's pane signals. `superviseHost.platform = 'darwin'` as
// sdk-thread/mac-host.test.ts does, so every test here runs on Linux too.

import { dlopen, FFIType } from 'bun:ffi'
import { afterEach, beforeEach, expect, it } from 'bun:test'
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
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS_FEATURE, MAIN_PANE_BY_APP_LINE, type MainStatus } from '@talos-app/protocol'
import { bridgeChildEnv, fakeSdkQuery, loadExampleConfig, t, waitFor } from '@talos-app/testkit'
import { agentLockPath, desktopJsonPath } from '../../src/app-managed.ts'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { openHistory } from '../../src/history-store.ts'
import { psInfo } from '../../src/lifecycle.ts'
import { mainEmitter } from '../../src/main-inbound.ts'
import {
  APP_HOLD_LOCKED_MAX_AGE_MS,
  APP_HOLD_WORD,
  holdMainInbound,
  MAIN_AGENTS_FILE,
  MAIN_APP_PANE_FILE,
  MAIN_LIVE_FILE,
  MAIN_POINTER,
  MAIN_SWITCH_FILE,
  MAIN_SWITCH_MAX_AGE_MS,
  MAIN_TURN_FILE,
  mainSwitchPending,
  raiseMainWake,
} from '../../src/main-wake.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { folderHash, profileFile, SEAL_HELD, WAITING } from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'
import { takeMainControl } from '../../src/session/sdk-main-control.ts'
import {
  APP_PANE_WAIT_LINE,
  type AppPaneRead,
  type AppPaneSignals,
  appPaneGone,
  appPaneSignals,
  SDK_HELD_STOPPED_LINE,
} from '../../src/supervisor/app-pane-main.ts'
import { readSupervisorConfig } from '../../src/supervisor/cli.ts'
import { firstStartWiring } from '../../src/supervisor/first-start-wiring.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { macMainHost } from '../../src/supervisor/main-mac-host.ts'
import { macMainWiring } from '../../src/supervisor/main-mac-wiring.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { NO_PANE_LINE, NoPaneHost } from '../../src/supervisor/no-pane-host.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { restartInputs } from '../../src/supervisor/restart-wiring.ts'
import type { AgentEntry } from '../../src/supervisor/takeover.ts'
import { workerPortFor } from '../../src/supervisor/worker-port-wiring.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { startHarness } from '../helpers.ts'
import { cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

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

it('does not start the SDK at boot while the app’s pane is up, and does after an owner start once it is gone', async () => {
  const w = world('sdk')
  w.app.paneUp = true
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0)
  await main.start()
  expect(w.sdk.children).toHaveLength(0)
  w.app.paneUp = false
  await w.advance(main, 1)
  expect(w.sdk.children).toHaveLength(1)
  await main.stop()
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

it('#1655: an SDK Main the owner stopped says so again before run/main-state goes stale; the closed-bridge stand-in writes none', async () => {
  const w = world('sdk')
  const wiring = firstStartWiring(w.home, w.userHome, () => {}, {
    readConfig: readSupervisorConfig,
    configPath: join(w.home, 'config.json'),
    statusPath: join(w.home, 'status-of-main.json'),
    writePrivate: (p, t) => writeFileSync(p, t),
  })
  w.deps.publish = (s) => {
    w.published.push(s)
    wiring.publish(s)
  }
  const stateFile = join(w.home, 'run', 'main-state')
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(1)
  await main.stop() // the owner's Stop: the host's bridge stays connected, with no session, so the beat can carry "stopped"
  expect(readFileSync(stateFile, 'utf8')).toBe('main=stopped\n')
  // the bridge's health beat reads the file only while it is under 15 s old: a stop that stands for minutes must keep saying it
  const before = w.published.length
  for (let i = 0; i < 4; i++) await w.advance(main, 6)
  expect(w.published.length).toBeGreaterThanOrEqual(before + 2)
  expect(w.published.length).toBeLessThanOrEqual(before + 6) // every few seconds, not every tick
  expect(readFileSync(stateFile, 'utf8')).toBe('main=stopped\n')
  // a supervisor that starts with the owner's Stop standing only has the app's stand-in: no bridge is up, no beat could carry it,
  // so no line is written for it (the app's own menu offers Start there)
  const held = world('sdk')
  const standIn = held.runtime()
  await standIn.attachOrStart(false)
  for (let i = 0; i < 3; i++) await held.advance(standIn, 6)
  expect(standIn.status().phase).toBe('stopped')
  expect(existsSync(join(held.home, 'run', 'main-state'))).toBe(false)
  const wiring2 = firstStartWiring(held.home, held.userHome, () => {}, {
    readConfig: readSupervisorConfig,
    configPath: join(held.home, 'config.json'),
    statusPath: join(held.home, 'status-of-main.json'),
    writePrivate: (p, t) => writeFileSync(p, t),
  })
  wiring2.publish(standIn.status())
  expect(existsSync(join(held.home, 'run', 'main-state'))).toBe(false)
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

it('Main starts with the usual setting when the Mac runtime choice cannot be read', async () => {
  for (const main of [{ runtime: 'both' }, { runtime: 7 }, 'sdk', []]) {
    const w = world(undefined)
    w.writeDesktop({ main, sdk_default: true })
    const m = w.runtime()
    await m.attachOrStart(true)
    expect(w.sdk.children).toHaveLength(1)
    expect(m.status().phase).toBe('running')
    await m.stop()
  }
})

it('on a Mac a second Talos home (a fleet install) keeps its own supervisor.json main.runtime; desktop.json speaks only for the app’s home', () => {
  const w = world('cli')
  const fleet = join(w.userHome, 'Talos', 'fleet-home')
  mkdirSync(fleet, { recursive: true })
  writeFileSync(join(fleet, 'supervisor.json'), JSON.stringify({ ...w.cfg, main: { runtime: 'sdk' } }))
  const fleetRead = readSupervisorConfig(fleet, w.userHome)
  expect((fleetRead as { runtime: string }).runtime).toBe('sdk')
  // desktop.json naming the fleet home as the app's makes it the app's again
  w.writeDesktop({ main: { runtime: 'cli' }, env: { TALOS_APP_HOME: fleet } })
  expect((readSupervisorConfig(fleet, w.userHome) as { runtime: string }).runtime).toBe('cli')
  // and the default app home then no longer reads desktop.json: its supervisor.json (no main) and sdk_default of its config.json decide
  expect((readSupervisorConfig(w.home, w.userHome) as { runtime: string }).runtime).toBe('cli')
})

it('a separate bridge home keeps the Mac app’s runtime choice with its supervisor', () => {
  const w = world('cli')
  writeFileSync(
    join(w.home, 'supervisor.json'),
    JSON.stringify({
      ...w.cfg,
      main: { runtime: 'sdk' },
      env: { TALOS_APP_HOME: 'bridge' },
    }),
  )
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'cli' })
})

it('on a Mac main.runtime is desktop.json’s; supervisor.json’s is ignored', () => {
  const w = world('cli')
  const o = JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8'))
  writeFileSync(join(w.home, 'supervisor.json'), JSON.stringify({ ...o, main: { runtime: 'sdk' } }))
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'cli' })
  superviseHost.platform = 'linux' // and on Linux it is the other way round
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'sdk' })
})

it('sdk_default alone gives sdk; an explicit value wins; a fleet-lead Main stays cli', () => {
  const w = world(undefined)
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'cli' })
  w.writeDesktop({ sdk_default: true })
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'sdk' })
  w.writeDesktop({ sdk_default: true, main: {} })
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'sdk' })
  w.writeDesktop({ sdk_default: true, main: { runtime: 'cli' } })
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'cli' })
  w.writeDesktop({ sdk_default: 'yes' })
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'cli' })
  // the fleet lead is Main itself: cli, and an explicit sdk says it was refused
  const config = loadExampleConfig('default')
  const lead = config.threads.find((t) => t.id === config.default_thread)!
  lead.session_opts = { model: 'sonnet', idle_park_min: 30, ...lead.session_opts, fleet_lead: true }
  writeJsonAtomic(join(w.home, 'config.json'), config)
  w.writeDesktop({ sdk_default: true })
  const byDefault = readSupervisorConfig(w.home, w.userHome)
  expect(byDefault).toMatchObject({ runtime: 'cli' })
  expect(byDefault).not.toHaveProperty('sdkRefusedForFleetLead')
  w.writeDesktop({ main: { runtime: 'sdk' } })
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'cli', sdkRefusedForFleetLead: true })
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

it('no login environment from the app holds the start', async () => {
  const w = world('sdk')
  rmSync(join(w.home, 'sdk-host', 'login-env.json'))
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().note).toContain('login environment')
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

it('the turn marker is written again every minute while a turn runs quietly, so the app can tell a live turn from a left one', async () => {
  const w = world('sdk')
  const main = w.runtime()
  await main.attachOrStart(true)
  raiseMainWake(w.home)
  await main.tick()
  await flush()
  const marker = () => JSON.parse(readFileSync(join(w.home, MAIN_TURN_FILE), 'utf8')) as { session: string; at: number }
  const at = marker().at
  expect(marker().session).toBe(ID)
  await w.advance(main, 30)
  expect(marker().at).toBe(at)
  await w.advance(main, 40) // no stream event at all in 70 s
  expect(marker().at).toBeGreaterThan(at)
  await main.stop()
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
/** Waits (scaled for a loaded machine) until a killed process is gone: it stays listed as a zombie until its parent has reaped it. */
async function goneWithin(pid: number) {
  for (let i = 0; i < 40 && alive(pid); i++) await Bun.sleep(t(25))
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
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
    (env) => env,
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

it('real signals: a live bridge.pid in the bridge’s home holds the pane, one in the supervisor’s home does not', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  holdAppLock(w.userHome)
  paneFile()
  liveBridge(w.home) // the supervisor's home is not where Main's bridge writes it here
  expect(await wiring.paneGone()).toBe(true)
  const pid = liveBridge(app)
  expect(alive(pid)).toBe(true)
  expect(await wiring.paneGone()).toBe(false)
  process.kill(-pid, 'SIGKILL')
  await goneWithin(pid)
  expect(await wiring.paneGone()).toBe(true) // the bridge went: a dead pid in bridge.pid is not a bridge
})

it('real signals: the app’s hold file with its lock held keeps the pane, and a lock that is free does not', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  const release = holdAppLock(w.userHome)
  paneFile()
  writeFileSync(join(app, MAIN_SWITCH_FILE), APP_HOLD_WORD)
  expect(await wiring.paneGone()).toBe(false)
  release()
  expect(await wiring.paneGone()).toBe(true) // the app quit and left its hold: no lock behind it
})

it('real signals: with no word from the app, the app’s lock and then the agent list for Main’s session decide', async () => {
  const { w, agents, wiring } = appWorld()
  const release = holdAppLock(w.userHome)
  expect(await wiring.paneGone()).toBe(false) // the app runs and has not said
  release()
  agents.list = [{ kind: 'interactive', pid: 4242, sessionId: ID, status: null, cwd: null }]
  expect(await wiring.paneGone()).toBe(false) // a claude for Main's session id
  agents.list = null
  expect(await wiring.paneGone()).toBe(false) // cannot tell
  agents.list = [
    { kind: 'interactive', pid: 4243, sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', status: null, cwd: null },
  ]
  expect(await wiring.paneGone()).toBe(true) // another session's
  agents.list = []
  expect(await wiring.paneGone()).toBe(true)
})

it('real signals: a pane file dated ahead is not trusted (not gone, audited once); a hold dated ahead is no hold', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  paneFile({ at: Date.now() + 60_000 })
  expect(await wiring.paneGone()).toBe(false) // even with the app not running and no claude
  expect(await wiring.paneGone()).toBe(false)
  expect(w.audit.filter((e) => e === 'main_stamp_in_future')).toHaveLength(1)
  paneFile({ at: Date.now() + 4_000 }) // within the 5 s of slack: trusted
  expect(await wiring.paneGone()).toBe(true)
  // the hold: the file's own time ahead of ours
  writeFileSync(join(app, MAIN_SWITCH_FILE), APP_HOLD_WORD)
  const later = new Date(Date.now() + 60_000)
  utimesSync(join(app, MAIN_SWITCH_FILE), later, later)
  expect(mainSwitchPending(app, Date.now(), true, true)).toBe(false)
  expect(mainSwitchPending(app, Date.now(), true, true)).toBe(false)
  expect(w.audit.filter((e) => e === 'main_stamp_in_future')).toHaveLength(1) // said once for the pane file; the hold has no sink here
  const heard: string[] = []
  const t = new Date(Date.now() + 90_000)
  utimesSync(join(app, MAIN_SWITCH_FILE), t, t)
  mainSwitchPending(app, Date.now(), true, true, (e) => heard.push(e))
  mainSwitchPending(app, Date.now(), true, true, (e) => heard.push(e))
  expect(heard).toEqual(['main_stamp_in_future'])
  // a supervisor's own JSON hold dated ahead is not trusted either
  writeFileSync(join(app, MAIN_SWITCH_FILE), JSON.stringify({ pid: process.pid, at: Date.now() + 60_000 }))
  expect(mainSwitchPending(app, Date.now(), false)).toBe(false)
  writeFileSync(join(app, MAIN_SWITCH_FILE), JSON.stringify({ pid: process.pid, at: Date.now() + 1_000 }))
  expect(mainSwitchPending(app, Date.now(), false)).toBe(true)
})

it('the runtime goes from cli to sdk only when the real pane file says so, through the wiring cli.ts builds', async () => {
  const { w, wiring, paneFile } = appWorld()
  holdAppLock(w.userHome)
  w.writeDesktop({ main: { runtime: 'cli' } })
  paneFile({ active: 'cli', pane_pid: 4242 })
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: wiring.paneGone })
  await main.attachOrStart(true)
  w.writeDesktop({ main: { runtime: 'sdk' } })
  await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().note).toBe(APP_PANE_WAIT_LINE)
  paneFile({ active: 'sdk', pane_pid: 0 })
  await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(1)
  await main.stop()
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
const readLive = (home: string) =>
  JSON.parse(readFileSync(join(home, MAIN_LIVE_FILE), 'utf8')) as { pid: number; at: number }

it('publishes run/main-sdk-live with the child’s pid, again every 30 s with no turn, and removes it once the child is gone', async () => {
  const w = world('sdk')
  const host = new MainSdkHost(w.deps, w.home, spawning(w), async (pid) => {
    process.kill(pid, 'SIGKILL')
    return 'gone'
  })
  await host.start()
  const pid = host.status().panePid as number
  expect(pid).toBeGreaterThan(0)
  expect(alive(pid)).toBe(true)
  expect(readLive(w.home)).toMatchObject({ pid, at: 100_000 })
  await w.advance(host, 20)
  expect(readLive(w.home).at).toBe(100_000) // not yet due
  await w.advance(host, 12) // 32 s: no turn has run at all
  expect(readLive(w.home)).toMatchObject({ pid, at: 132_000 })
  await w.advance(host, 31)
  expect(readLive(w.home).at).toBe(163_000)
  await host.stop({ quiet: true })
  await goneWithin(pid)
  expect(alive(pid)).toBe(false)
  expect(existsSync(join(w.home, MAIN_LIVE_FILE))).toBe(false)
})

it('run/main-sdk-live stays while the child is still up, and goes only after it is reaped', async () => {
  const w = world('sdk')
  let gone = false
  const host = new MainSdkHost(w.deps, w.home, spawning(w), async (pid) => {
    if (gone) process.kill(pid, 'SIGKILL')
    return gone ? 'gone' : 'alive'
  })
  await host.start()
  const pid = host.status().panePid as number
  await host.stop({ quiet: true })
  expect(host.status().phase).toBe('blocked') // the child did not exit
  expect(alive(pid)).toBe(true)
  expect(readLive(w.home).pid).toBe(pid)
  gone = true
  await host.tick()
  await goneWithin(pid)
  expect(alive(pid)).toBe(false)
  expect(existsSync(join(w.home, MAIN_LIVE_FILE))).toBe(false)
})

// ---- the holds ------------------------------------------------------------------------------------------------------------------

it('at attach the app’s hold is never removed; a hold whose writer is gone, or this supervisor’s own, is', async () => {
  const w = world('sdk')
  const file = join(w.home, MAIN_SWITCH_FILE)
  mkdirSync(join(w.home, 'run'), { recursive: true })
  writeFileSync(file, APP_HOLD_WORD)
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(readFileSync(file, 'utf8')).toBe(APP_HOLD_WORD)
  await main.stop()
  const dead = Bun.spawnSync(['true']).pid // a pid that has run and exited
  writeFileSync(file, JSON.stringify({ pid: dead, at: Date.now() }))
  holdMainInbound(w.home, false)
  expect(existsSync(file)).toBe(false)
  holdMainInbound(w.home, true) // this supervisor's own
  holdMainInbound(w.home, false)
  expect(existsSync(file)).toBe(false)
  const other = Bun.spawn(['sleep', '30'], { detached: true } as never)
  spawned.push(other)
  writeFileSync(file, JSON.stringify({ pid: other.pid, at: Date.now() })) // another live supervisor's
  holdMainInbound(w.home, false)
  expect(existsSync(file)).toBe(true)
  writeFileSync(file, 'something unknown')
  holdMainInbound(w.home, false)
  expect(existsSync(file)).toBe(true)
})

it('on a Mac the app’s hold counts past 120 s while its lock is held, up to 15 minutes, and not otherwise', () => {
  const w = world('cli')
  mkdirSync(join(w.home, 'run'), { recursive: true })
  writeFileSync(join(w.home, MAIN_SWITCH_FILE), APP_HOLD_WORD)
  const t = Date.now()
  const at = (s: number) => t + s * 1000
  expect(mainSwitchPending(w.home, at(60), true, true)).toBe(true)
  expect(mainSwitchPending(w.home, at(200), true, true)).toBe(true) // older than 120 s, lock held
  expect(mainSwitchPending(w.home, at(14 * 60), true, true)).toBe(true)
  expect(mainSwitchPending(w.home, at(16 * 60), true, true)).toBe(false) // the upper bound
  expect(mainSwitchPending(w.home, at(200), true, false)).toBe(false) // the lock is free: a left file
  expect(mainSwitchPending(w.home, at(200), true, undefined)).toBe(false)
  expect(mainSwitchPending(w.home, at(100), true, undefined)).toBe(true)
})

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

it('a second Talos home on the Mac ignores the app’s hold and lock, as on Linux: the message goes to the channel', async () => {
  const w = world('cli')
  const other = join(w.root, 'fleet-home') // not the home desktop.json names
  mkdirSync(join(other, 'run'), { recursive: true })
  const file = join(other, MAIN_SWITCH_FILE)
  writeFileSync(file, APP_HOLD_WORD)
  const old = new Date(Date.now() - 5 * 60_000)
  utimesSync(file, old, old)
  const homeWas = process.env.HOME
  process.env.HOME = w.userHome
  holdAppLock(w.userHome) // the app is running, its lock is held
  const h = openHistory(join(other, 'history.sqlite'))
  try {
    const channel: string[] = []
    const emit = mainEmitter(
      {
        mode: 'live',
        env: {},
        store: h,
        paths: { home: other },
        clock: { now: Date.now },
        log: { warn: () => {} },
      } as never,
      async (n) => {
        channel.push(n.content)
      },
    )
    await emit({ content: 'hello', meta: { thread_id: 't', kind: 'text', message_id: '1' } })
    expect(channel).toEqual(['hello'])
  } finally {
    if (homeWas === undefined) delete process.env.HOME
    else process.env.HOME = homeWas
    h.close()
  }
})

// ---- Main's runtime on a Mac: the table the app's Swift reads too -----------------------------------------------------------------

type RuntimeVector = { name: string; platform: string; desktop: string | null; config: string | null; runtime: string }
const vectorFile = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../desktop/Tests/Fixtures/sdk-handoff/main-runtime.json',
)

it('Main’s runtime on a Mac follows the shared vector table (apps/desktop/Tests/Fixtures/sdk-handoff/main-runtime.json)', () => {
  const table = JSON.parse(readFileSync(vectorFile, 'utf8')) as { cases: RuntimeVector[] }
  expect(table.cases.length).toBeGreaterThan(10)
  for (const c of table.cases) {
    const w = world(undefined)
    superviseHost.platform = c.platform
    if (c.desktop === null) rmSync(desktopJsonPath(w.userHome))
    else writeFileSync(desktopJsonPath(w.userHome), c.desktop)
    if (c.config !== null) writeFileSync(join(w.home, 'config.json'), c.config)
    const read = readSupervisorConfig(w.home, w.userHome)
    expect([c.name, 'error' in read ? 'invalid' : read.runtime]).toEqual([c.name, c.runtime])
  }
})

it('a Mac has no workers switch: supervisor.json workers:false changes nothing there, and still does on Linux', () => {
  const w = world('sdk')
  const lead = JSON.stringify({
    default_thread: 'general',
    dedicated: { enabled: true },
    threads: [
      { id: 'general', kind: 'fixed' },
      { id: 'trip', kind: 'user', session: 'dedicated', session_opts: { fleet_lead: true } },
    ],
  })
  writeFileSync(join(w.home, 'config.json'), lead)
  writeFileSync(join(w.home, 'supervisor.json'), JSON.stringify({ ...w.cfg, workers: false, main: { runtime: 'sdk' } }))
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'sdk' })
  superviseHost.platform = 'linux'
  expect(readSupervisorConfig(w.home, w.userHome)).toMatchObject({ runtime: 'cli', sdkRefusedForFleetLead: true })
  // a second Talos home on a Mac (a fleet install) keeps the Linux rule
  superviseHost.platform = 'darwin'
  const fleet = join(w.userHome, 'Talos', 'fleet-home')
  mkdirSync(fleet, { recursive: true })
  writeFileSync(join(fleet, 'config.json'), lead)
  writeFileSync(join(fleet, 'supervisor.json'), JSON.stringify({ ...w.cfg, workers: false, main: { runtime: 'sdk' } }))
  expect(readSupervisorConfig(fleet, w.userHome)).toMatchObject({ runtime: 'cli', sdkRefusedForFleetLead: true })
})

// ---- no run/main-state under the app's pane; the refusing pane host --------------------------------------------------------------

it('no run/main-state is written while Main’s pane is the app’s, and one is for an SDK Main', async () => {
  const w = world('cli')
  const wiring = firstStartWiring(w.home, w.userHome, () => {}, {
    readConfig: readSupervisorConfig,
    configPath: join(w.home, 'config.json'),
    statusPath: join(w.home, 'status-of-main.json'),
    writePrivate: (p, t) => writeFileSync(p, t),
  })
  const main = w.runtime()
  await main.attachOrStart(true)
  wiring.publish(main.status())
  expect(main.status().paneRunBy).toBe('app')
  expect(existsSync(join(w.home, 'status-of-main.json'))).toBe(true) // the status file is still written
  expect(existsSync(join(w.home, 'run', 'main-state'))).toBe(false)
  wiring.publish({ phase: 'running', sessionId: ID, panePid: 7, bridgeLive: true, restarts: [] })
  expect(readFileSync(join(w.home, 'run', 'main-state'), 'utf8')).toBe('main=running\n')
})

it('a Mac with no tmux gets a pane host that refuses with one line, and the callers that reach it cope', async () => {
  const host = new NoPaneHost()
  await expect(host.start({} as never)).rejects.toThrow(NO_PANE_LINE)
  await expect(host.restart({} as never)).rejects.toThrow(NO_PANE_LINE)
  expect(await host.send(new Uint8Array([13]))).toBe('refused')
  expect(await host.sendDialogKey('Enter')).toBe('refused')
  expect(await host.visibleRows()).toBeNull()
  expect(await host.clientActivities()).toBeNull() // "cannot read": every typing guard reads it as someone typing
  expect(await host.probe()).toEqual({ kind: 'unknown' })
  expect(NO_PANE_LINE).toBe('Main’s pane is run by the app on a Mac')
  // the restart actor's inputs read the clients: unreadable is "attached unknown", not a crash
  const cfg = readSupervisorConfig(world('cli').home, world('cli').userHome)
  const inputs = await restartInputs({
    readCfg: () => cfg,
    main: {
      status: () => ({ phase: 'idle', sessionId: ID, panePid: null, bridgeLive: false, restarts: [] }),
      launchEnv: () => null,
    },
    host,
    configPath: '/nonexistent',
    resolveClaude: () => null,
    env: () => ({}),
  })
  expect(inputs.attached).toBeNull()
  // the thread lifecycle's port on a Mac with no tmux builds this host, not a tmux host named after a binary that is not there
  const port = workerPortFor({
    home: '/h',
    userHome: '/u',
    tmux: null,
    main: {},
    configReaders: {},
    launchCfg: () => null,
  } as never)
  expect(port.panes.hostFor('trip')).toBeInstanceOf(NoPaneHost)
  await expect(port.panes.hostFor('trip').start({} as never)).rejects.toThrow(NO_PANE_LINE)
})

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

it('a cold start that waits on the takeover check does not spawn when the owner now wants cli', async () => {
  const w = world('sdk')
  let release: () => void = () => {}
  const waited = new Promise<void>((r) => {
    release = r
  })
  w.deps.takeover = async () => {
    await waited
    return []
  }
  const main = w.runtime()
  const starting = main.attachOrStart(true)
  await flush()
  w.writeDesktop({ main: { runtime: 'cli' } })
  release()
  await starting
  expect(w.sdk.children).toHaveLength(0)
  await w.advance(main, 5)
  await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(0)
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
    const result = (id: unknown) => h.app.expectFrame('session.control.result', (f) => f.control_id === id)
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

it('the owner stopping SDK Main from the phone is not a turn that ended in silence: no extra pass (#2058)', async () => {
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
  const state = () =>
    withDebt(
      w.home,
      () => Date.now(),
      (d) => d.get('m_stopme')?.state,
      undefined,
    )
  try {
    await host.start()
    const child = w.sdk.last()
    const control = async (fields: Record<string, unknown>) =>
      (await h.app.sendSessionControl('general', fields)).control_id
    const result = (id: unknown) => h.app.expectFrame('session.control.result', (f) => f.control_id === id)
    const compact = await control({ action: 'compact', args: 'keep decisions' })
    await applyRequest()
    expect(await result(compact)).toMatchObject({ ok: true })
    h.bridge.optionCTick()
    const busy = await h.app.expectFrame('session.state', (f) => f.state.busy === true && !!f.state.turn_id)
    withDebt(
      w.home,
      () => Date.now(),
      (d) => d.arm('main', 'general', 'm_stopme', 'Is the Ferris Quay boat booked?', { trust: 'owner', kind: 'text' }),
      false,
    )
    const stop = await control({ action: 'stop', turn_id: busy.state.turn_id })
    await applyRequest()
    expect(await result(stop)).toMatchObject({ ok: true })
    expect(child.interrupts).toBe(1)
    const typed = child.inputs.length
    await flush() // the interrupt ended the turn with its aborted result
    await flush()
    expect(state()).toBe('abandoned')
    expect(child.inputs).toHaveLength(typed)
  } finally {
    clearInterval(tickBridge)
    await host.stop({ quiet: true })
    await h.stop()
  }
})

it('a pane start between the last pane read and the SDK spawn sees Main already claimed', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  holdAppLock(w.userHome)
  paneFile()
  let paneStarted = false
  const host = new MainSdkHost(w.deps, w.home, w.sdk.queryFn, undefined, undefined, async () => {
    const gone = await wiring.paneGone()
    if (!existsSync(join(app, MAIN_LIVE_FILE))) {
      paneFile({ active: 'cli', pane_pid: 4242 })
      paneStarted = true
    }
    return gone ? null : APP_PANE_WAIT_LINE
  })
  await host.start()
  try {
    expect(w.sdk.children).toHaveLength(1)
    expect(paneStarted).toBe(false)
  } finally {
    await host.stop({ quiet: true })
  }
})

it('releases the SDK launch claim when the pane refuses the start', async () => {
  const w = world('sdk')
  let pid: number | undefined
  const host = new MainSdkHost(w.deps, w.home, w.sdk.queryFn, undefined, undefined, async () => {
    if (existsSync(join(w.home, MAIN_LIVE_FILE))) pid = readLive(w.home).pid
    return APP_PANE_WAIT_LINE
  })
  await host.start()
  expect(pid).toBe(process.pid)
  expect(w.sdk.children).toHaveLength(0)
  expect(existsSync(join(w.home, MAIN_LIVE_FILE))).toBe(false)
})

it('a fresh token restarts signed-out SDK Main with no pane host', async () => {
  const w = world('sdk')
  const signedOut = fakeSdkQuery({ account: null })
  const main = new MainRuntime(w.home, w.deps, signedOut.queryFn, undefined, { paneGone: async () => true })
  await main.attachOrStart(true)
  expect(main.signedOut()).toBe(true)
  const wiring = firstStartWiring(w.home, w.userHome, () => {}, {
    readConfig: readSupervisorConfig,
    configPath: join(w.home, 'config.json'),
    statusPath: join(w.home, 'status-of-main.json'),
    writePrivate: (p, t) => writeFileSync(p, t),
  })
  const restart = wiring.tokenRestart(main, join(w.home, 'stopped'))
  writeFileSync(join(w.home, 'claude-oauth-token'), 'test-token'.repeat(4), { mode: 0o600 })
  await restart.tick()
  await restart.tick()
  expect(signedOut.children).toHaveLength(2)
})

// ---- the supervisor's own bridge is not the app's pane ------------------------------------------------------------------------

it('real signals: a bridge.pid naming a pid the caller owns does not hold the pane; a foreign pid still does', async () => {
  const { w, app, wiring, paneFile } = appWorld()
  holdAppLock(w.userHome)
  paneFile() // fresh, active sdk, pane_pid 0
  const pid = liveBridge(app)
  expect(alive(pid)).toBe(true)
  expect(await wiring.paneGone((p) => p === pid)).toBe(true) // (a) ours: the app's pane is gone
  expect(await wiring.paneGone((p) => p !== pid)).toBe(false) // (b) another process's bridge: the pane is up
  expect(await wiring.paneGone(() => false)).toBe(false)
  expect(await wiring.paneGone()).toBe(false) // no `ours` given: unchanged
})

it('the same two cases through appPaneSignals itself', async () => {
  const { w, app, paneFile } = appWorld()
  holdAppLock(w.userHome)
  paneFile()
  const pid = liveBridge(app)
  const read = (ours?: (pid: number) => boolean) =>
    appPaneGone(appPaneSignals(w.userHome, () => app, { ours, mainClaudeUp: async () => false }))
  expect(await read((p) => p === pid)).toBe(true)
  expect(await read((p) => p === pid + 1)).toBe(false)
  expect(await read()).toBe(false)
})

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

it('#1441: a hold from the first start, then sdk_default off and on again by hand, still clears when the app proves the seal', async () => {
  const w = world('sdk')
  rmSync(join(w.home, 'sdk-host', 'seal-ok'))
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(main.status().phase).toBe('starting')
  w.writeDesktop({ main: { runtime: 'cli' } })
  for (let i = 0; i < 3; i++) await w.advance(main, 2)
  expect(main.status()).toMatchObject({ paneRunBy: 'app' })
  w.writeDesktop({ main: { runtime: 'sdk' } })
  for (let i = 0; i < 3; i++) await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().note).toBe('waiting for the Talos app to open')
  writeFileSync(join(w.home, 'sdk-host', 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  for (let i = 0; i < 3; i++) await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(1)
  expect(main.status()).toMatchObject({ phase: 'running' })
  await main.stop()
})

it('#1436: only a start that waits for an absent app is told as such, once per look; the app’s own reason, and a start that goes on, release it', async () => {
  const w = world('sdk')
  const calls: boolean[] = []
  w.deps.appAway = (held) => calls.push(held)
  const seal = join(w.home, 'sdk-host', 'seal-ok')
  writeFileSync(seal, `ok ${Math.floor(Date.now() / 1000) - 600}\n`) // the app is closed
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(main.status().note).toBe('waiting for the Talos app to open')
  expect(calls).toEqual([true])
  await w.advance(main, 2)
  expect(calls).toEqual([true, true])
  // the app is there but says the seal is bad: its own reason is a hold of another kind, so the absent-app look is released
  mkdirSync(join(w.home, 'sdk-host', 'why'), { recursive: true })
  writeFileSync(join(w.home, 'sdk-host', 'why', '_seal'), 'the app’s code signature does not check out')
  await w.advance(main, 2)
  expect(calls).toEqual([true, true, false])
  // the seal is proven: Main goes on
  rmSync(join(w.home, 'sdk-host', 'why', '_seal'))
  writeFileSync(seal, `ok ${Math.floor(Date.now() / 1000)}\n`)
  await w.advance(main, 2)
  expect(main.status()).toMatchObject({ phase: 'running' })
  expect(calls).toEqual([true, true, false, false]) // the hold's release says it once more; never true again
  await main.stop()
})

it('#1436 wiring: the notice goes through the owner’s channel once, not after a deliberate quit of this boot, not with the app running', async () => {
  const w = world('sdk')
  const run = async (o: { quit: string | null; running: boolean; bootMs?: number }) => {
    const said: string[] = []
    let t = 0
    const m = macMainWiring(
      w.home,
      w.userHome,
      () => {},
      (e) => e,
      async () => null,
      (e) => said.push(e.kind === 'sdk_line' ? e.text : '?'),
      {
        appRunning: async () => o.running,
        quitMarker: () => o.quit,
        bootMs: () => o.bootMs ?? 1000,
        now: () => t,
      },
    )
    for (const s of [0, 30, 61, 90]) {
      t = s
      m.appAway(true)
      await flush()
    }
    return said
  }
  expect(await run({ quit: null, running: false })).toEqual(["Talos isn't open. Open Talos to start your agent."])
  expect(await run({ quit: JSON.stringify({ at: 2000 }), running: false })).toEqual([])
  expect(await run({ quit: JSON.stringify({ at: 500 }), running: false })).toHaveLength(1) // an earlier boot's quit
  expect(await run({ quit: null, running: true })).toEqual([])
})

// ---- SDK Main's background tasks in the Your agent sheet (#1788): the host's file, the bridge's held snapshot, the signed Stop ----------

const readAgentsFile = (home: string) =>
  JSON.parse(readFileSync(join(home, MAIN_AGENTS_FILE), 'utf8')) as {
    session: string
    epoch: string
    at: number
    snapshot: { can_stop: boolean; session_id: string; rows: Array<{ id: string; status: string; stoppable: boolean }> }
  }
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
    relay: { relayFeatures: [AGENTS_FEATURE] },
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
  const result = (id: string) => h.app.expectFrame('session.control.result', (f) => f.control_id === id)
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

it('Main’s options declare perTaskStopAffordance, so the app’s turn Stop leaves background tasks alone', async () => {
  const w = world('sdk')
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.last().options.perTaskStopAffordance).toBe(true)
  await main.stop()
})

it('the host says nothing about tasks until init, then an empty snapshot that can stop, and removes the file when Main is gone', async () => {
  const w = world('sdk')
  w.deps.wallMs = Date.now
  const host = new MainSdkHost(w.deps, w.home, spawning(w), async (pid) => {
    process.kill(pid, 'SIGKILL')
    return 'gone'
  })
  await host.start()
  expect(existsSync(join(w.home, MAIN_AGENTS_FILE))).toBe(false) // silence is not "nothing is running"
  const child = w.sdk.last()
  child.say({ type: 'system', subtype: 'init', session_id: child.sessionId })
  await flush()
  const file = readAgentsFile(w.home)
  expect(file.snapshot).toMatchObject({ can_stop: true, session_id: child.sessionId, rows: [] })
  expect(file.session).toBe(child.sessionId)
  expect(statSync(join(w.home, MAIN_AGENTS_FILE)).mode & 0o777).toBe(0o600)
  await host.stop({ quiet: true })
  expect(existsSync(join(w.home, MAIN_AGENTS_FILE))).toBe(false)
})

it('a query with no stopTask publishes rows that cannot be stopped', async () => {
  const sdk = fakeSdkQuery({ stopTask: 'none' })
  const w = world('sdk')
  w.sdk = sdk
  w.deps.wallMs = Date.now
  const host = new MainSdkHost(w.deps, w.home, spawning(w), async (pid) => {
    process.kill(pid, 'SIGKILL')
    return 'gone'
  })
  await host.start()
  const child = w.sdk.last()
  child.say({ type: 'system', subtype: 'init', session_id: child.sessionId })
  await flush()
  expect(readAgentsFile(w.home).snapshot.can_stop).toBe(false)
  await host.stop({ quiet: true })
})

it('SDK Main’s background shell reaches the bridge as one live row and its stop edge ends it', async () => {
  const u = await agentsUp()
  try {
    const frame = await u.h.relay.expectFrame(
      'session.agents',
      (f) => (f.agents as { rows: unknown[] }).rows.length === 1,
      {
        direction: 'from_bridge',
      },
    )
    expect((frame.agents as { rows: Array<Record<string, unknown>> }).rows[0]).toMatchObject({
      id: 'bg1',
      kind: 'shell',
      status: 'running',
      stoppable: true,
    })
    expect(u.h.bridge.ctx.mod.liveMainAgents()?.can_stop).toBe(true)
    await u.step({ subtype: 'task_notification', task_id: 'bg1', status: 'stopped', summary: 's', output_file: '/x' })
    await u.host.tick()
    await waitFor(() => u.h.bridge.ctx.mod.liveMainAgents()?.rows[0]?.status === 'killed', 3000, 'the row ends')
  } finally {
    await u.down()
  }
})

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

it('agent_stop on SDK Main is dispatched through .main-control with the epoch', async () => {
  const u = await agentsUp()
  try {
    const id = await u.stopFrame('bg1')
    await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
    const req = JSON.parse(readFileSync(u.requestPath, 'utf8')) as { epoch: string; frame: Record<string, unknown> }
    expect(req.epoch).toBe(
      (JSON.parse(readFileSync(join(u.w.home, MAIN_LIVE_FILE), 'utf8')) as { epoch: string }).epoch,
    )
    expect(req.frame).toMatchObject({ action: 'agent_stop', agent_id: 'bg1', control_id: id })
    expect(req.frame.osig).toBeTruthy() // the owner's signature rides along: the host checks it itself
    expect(u.h.bridge.ctx.store.kvGet(`ctd:${id}`)).toBe(`main:${req.epoch}`)
    expect(u.child.stoppedTasks).toEqual([]) // nothing runs until the host takes it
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

it('the host refuses a stop for a task its own tracker does not hold live, even when the bridge holds it as stoppable', async () => {
  const u = await agentsUp()
  try {
    // a forged (or stale) hand-off file with a fresh `at`: the bridge now holds "ghost" as a live stoppable row
    const file = join(u.w.home, MAIN_AGENTS_FILE)
    const held = readAgentsFile(u.w.home)
    const ghost = { ...held.snapshot.rows[0], id: 'ghost' }
    writeFileSync(file, JSON.stringify({ ...held, at: Date.now(), snapshot: { ...held.snapshot, rows: [ghost] } }))
    await waitFor(
      () => u.h.bridge.ctx.mod.liveMainAgents()?.rows[0]?.id === 'ghost',
      3000,
      'the bridge holds the ghost',
    )
    const id = await u.stopFrame('ghost')
    await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
    await u.host.tick()
    expect(await u.result(id)).toMatchObject({ ok: false, code: 'agent_not_found' })
    expect(u.child.stoppedTasks).toEqual([]) // the host's own rows are the last word
    // an id the tracker knows as ENDED is refused the same way
    await u.step({ subtype: 'task_notification', task_id: 'bg1', status: 'completed' })
    writeFileSync(
      file,
      JSON.stringify({ ...held, at: Date.now(), snapshot: { ...held.snapshot, rows: [held.snapshot.rows[0]] } }),
    )
    // #2069: wait for the forged row (bg1 live), not just its id: the host's own snapshot of the step above holds bg1 as
    // completed, and a stop sent while the bridge still holds that is refused by the bridge itself, with no request file
    await waitFor(
      () => {
        const row = u.h.bridge.ctx.mod.liveMainAgents()?.rows[0]
        return row?.id === 'bg1' && row.status === 'running'
      },
      3000,
      'the bridge holds the old row again, live',
    )
    const again = await u.stopFrame('bg1')
    await waitFor(() => existsSync(u.requestPath), 3000, 'the second request file')
    await u.host.tick()
    expect(await u.result(again)).toMatchObject({ ok: false, code: 'agent_not_found' })
    expect(u.child.stoppedTasks).toEqual([])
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
  'a turn Stop with no background task says plain Stopped., and an idle Stop with none behaves as before',
  async () => {
    const u = await agentsUp(undefined, false)
    try {
      expect(await stopTurn(u)).toMatchObject({ ok: true, text: 'Stopped.' })
      // idle, no task: the shown state is the real idle one (no Stop), and a tap on its epoch is a turn mismatch as before
      const f = await u.h.app.sendSessionControl('general', { action: 'stop', turn_id: liveEpoch(u) })
      expect(await u.result(f.control_id as string)).toMatchObject({ ok: false, code: 'turn_mismatch' })
      expect(existsSync(u.requestPath)).toBe(false)
      expect(u.child.stoppedTasks).toEqual([])
    } finally {
      await u.down()
    }
  },
  t(30_000),
)

it(
  'an idle Stop stops every live task, including the ones past the sheet’s 50 rows',
  async () => {
    const u = await agentsUp(undefined, false)
    try {
      const tasks = Array.from({ length: 51 }, (_, i) => ({
        task_id: `bg${i}`,
        task_type: 'local_bash',
        description: `job ${i}`,
      }))
      await u.step({ subtype: 'background_tasks_changed', tasks })
      await waitFor(() => u.h.bridge.ctx.mod.liveMainAgents()?.rows.length === 50, 3000, 'the bridge holds 50 rows')
      const { id, shown } = await idleStop(u)
      expect(shown.state.capabilities).toContain('stop')
      await waitFor(() => existsSync(u.requestPath), 3000, 'the idle stop request')
      await u.host.tick()
      expect(await u.result(id)).toMatchObject({ ok: true, text: 'Stopped 51 background tasks.' })
      expect([...u.child.stoppedTasks].sort()).toEqual(tasks.map((x) => x.task_id).sort())
    } finally {
      await u.down()
    }
  },
  t(30_000),
)

it(
  'an idle Stop that cannot stop a task says Couldn’t stop N',
  async () => {
    const u = await agentsUp(fakeSdkQuery({ stopTask: 'throw' }))
    try {
      const { id } = await idleStop(u)
      await waitFor(() => existsSync(u.requestPath), 3000, 'the idle stop request')
      await u.host.tick()
      expect(await u.result(id)).toMatchObject({ ok: false, code: 'worker_unavailable', text: "Couldn't stop 1." })
      expect(u.child.stoppedTasks).toEqual(['bg1'])
    } finally {
      await u.down()
    }
  },
  t(30_000),
)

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
  'a main-agents file of another session or epoch is no host’s: one unknown snapshot and no Stop',
  async () => {
    for (const forged of [{ session: 'someone-elses-session' }, { epoch: 'not-a-live-epoch' }]) {
      const u = await agentsUp()
      try {
        const frames = () =>
          u.h.relay.rec.frames.filter((r) => r.frame.type === 'session.agents' && r.direction === 'from_bridge')
        const status = (f: { frame: unknown }) =>
          (f.frame as { agents: { rows: Array<{ status: string }> } }).agents.rows[0]?.status
        const file = join(u.w.home, MAIN_AGENTS_FILE)
        const held = readAgentsFile(u.w.home)
        writeFileSync(file, JSON.stringify({ ...held, ...forged, at: Date.now() }))
        await waitFor(() => frames().some((f) => status(f) === 'unknown'), 3000, 'the unknown snapshot')
        await new Promise((r) => setTimeout(r, t(200)))
        expect(frames().filter((f) => status(f) === 'unknown')).toHaveLength(1)
        expect(u.h.bridge.ctx.mod.liveMainAgents()).toBeUndefined()
        expect(await u.result(await u.stopFrame('bg1'))).toMatchObject({ ok: false, code: 'agent_not_found' })
        expect(existsSync(u.requestPath)).toBe(false)
      } finally {
        await u.down()
      }
    }
  },
  t(60_000),
)

it(
  'takeMainControl answers worker_unavailable when stopTask throws or times out, and a query without one is refused up front',
  async () => {
    const thrown = await agentsUp(fakeSdkQuery({ stopTask: 'throw' }))
    try {
      const id = await thrown.stopFrame('bg1')
      await waitFor(() => existsSync(thrown.requestPath), 3000, 'the request file')
      await thrown.host.tick()
      expect(await thrown.result(id)).toMatchObject({ ok: false, code: 'worker_unavailable' })
      expect(thrown.child.stoppedTasks).toEqual(['bg1'])
    } finally {
      await thrown.down()
    }
    // no stopTask on the query: the host says can_stop false, so the bridge never hands the stop over
    const old = await agentsUp(fakeSdkQuery({ stopTask: 'none' }))
    try {
      expect(await old.result(await old.stopFrame('bg1'))).toMatchObject({ ok: false, code: 'agent_not_found' })
      expect(existsSync(old.requestPath)).toBe(false)
    } finally {
      await old.down()
    }
    // a stopTask that never answers: the same answer once the bound is up (a short bound here, 15 s in the host)
    const u = await agentsUp()
    try {
      const id = await u.stopFrame('bg1')
      await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
      const epoch = (JSON.parse(readFileSync(u.requestPath, 'utf8')) as { epoch: string }).epoch
      await takeMainControl(
        u.w.home,
        Date.now,
        () => ({ epoch, busy: false }),
        async () => {},
        () => false,
        () => new Promise<boolean>(() => {}),
        t(100),
      )
      const stored = u.h.bridge.ctx.store.kvGet(`ctd:${id}`) ?? ''
      expect(JSON.parse(stored)).toMatchObject({ ok: false, code: 'worker_unavailable', control_id: id })
    } finally {
      await u.down()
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

it('a stale main-agents file gives one unknown snapshot', async () => {
  const u = await agentsUp()
  try {
    const live = (f: { agents: unknown }) => (f.agents as { rows: Array<{ status: string }> }).rows[0]?.status
    const frames = () =>
      u.h.relay.rec.frames.filter((r) => r.frame.type === 'session.agents' && r.direction === 'from_bridge')
    await waitFor(() => frames().some((r) => live(r.frame as never) === 'running'), 3000, 'the live row went out')
    const file = join(u.w.home, MAIN_AGENTS_FILE)
    const held = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...held, at: Date.now() - 5 * 60_000 })) // the host stopped writing
    await waitFor(() => frames().some((r) => live(r.frame as never) === 'unknown'), 3000, 'the unknown snapshot')
    await new Promise((r) => setTimeout(r, t(200))) // polls go on; nothing more is said
    const unknown = frames().filter((r) => live(r.frame as never) === 'unknown')
    expect(unknown).toHaveLength(1)
    expect((unknown[0]!.frame as unknown as { agents: { can_stop: boolean } }).agents.can_stop).toBe(false)
    expect(u.h.bridge.ctx.mod.liveMainAgents()).toBeUndefined() // no Stop on a stale list
    expect(await u.result(await u.stopFrame('bg1'))).toMatchObject({ ok: false, code: 'agent_not_found' })
  } finally {
    await u.down()
  }
})

it('ready.session_agents refills from the held SDK Main snapshot after a relay reconnect', async () => {
  const u = await agentsUp()
  try {
    const frames = () =>
      u.h.relay.rec.frames.filter((r) => r.frame.type === 'session.agents' && r.direction === 'from_bridge')
    await waitFor(() => frames().length > 0, 3000, 'the first snapshot')
    const before = frames().length
    u.h.relay.kickBridge(1012)
    await waitFor(() => frames().length > before, 5000, 'the snapshot again after the reconnect')
    const again = frames().at(-1)?.frame as unknown as { agents: { rows: Array<{ id: string }> } }
    expect(again.agents.rows.map((r) => r.id)).toEqual(['bg1'])
  } finally {
    await u.down()
  }
})

it('an older host with no file at all leaves the bridge holding nothing, and a Stop is refused', async () => {
  const u = await agentsUp(undefined, false)
  try {
    rmSync(join(u.w.home, MAIN_AGENTS_FILE), { force: true })
    expect(u.h.bridge.ctx.mod.liveMainAgents()?.rows ?? []).toEqual([])
    expect(await u.result(await u.stopFrame('bg1'))).toMatchObject({ ok: false, code: 'agent_not_found' })
  } finally {
    await u.down()
  }
})
