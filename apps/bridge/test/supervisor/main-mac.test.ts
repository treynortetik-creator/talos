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
import { AGENTS_FEATURE, SESSION_TURN_THREAD_FEATURE } from '@talos-app/protocol'
import { fakeSdkQuery, t, waitFor } from '@talos-app/testkit'
import { agentLockPath, desktopJsonPath } from '../../src/app-managed.ts'
import { openHistory } from '../../src/history-store.ts'
import { mainEmitter } from '../../src/main-inbound.ts'
import {
  APP_HOLD_WORD,
  MAIN_APP_PANE_FILE,
  MAIN_POINTER,
  MAIN_SWITCH_FILE,
  MAIN_TURN_FILE,
  raiseMainWake,
} from '../../src/main-wake.ts'
import { folderHash, profileFile } from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { takeMainControl } from '../../src/session/sdk-main-control.ts'
import { appPaneGone } from '../../src/supervisor/app-pane-main.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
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
  writeFileSync(env, JSON.stringify({ HOME: '/nohome/alex', PATH: '/usr/bin:/bin' }))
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
  const hostPane = new FakeHost()
  let now = 100
  const macSdk = macMainHost({ home, audit: () => {} })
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
    audit: () => {},
    publish: () => {},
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
    hostPane,
    writeDesktop,
    runtime: runtime_,
    advance: async (m: { tick: () => Promise<void> }, s: number) => {
      now += s
      await m.tick()
    },
  }
}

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

it('cli to sdk waits for the app’s pane to be gone, then starts Main with the same id', async () => {
  const w = world('cli')
  w.app.paneUp = true
  const main = w.runtime()
  await main.attachOrStart(true)
  w.writeDesktop({ main: { runtime: 'sdk' } })
  for (let i = 0; i < 3; i++) await w.advance(main, 5)
  expect(w.sdk.children).toHaveLength(0)
  w.app.paneUp = false
  await w.advance(main, 1)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.sdk.last().options.sessionId ?? w.sdk.last().options.resume).toBe(ID)
  expect(main.status().phase).toBe('running')
  expect(main.status().paneRunBy).toBeUndefined()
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
  expect(main.status().paneRunBy).toBe('app')
  expect(w.hostPane.launches).toHaveLength(0)
  // the session id in supervisor.json is untouched: the app's pane resumes it
  expect(JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')).session.id).toBe(ID)
  await main.stop()
})

it('Main waits for a valid app seal before starting', async () => {
  const w = world('sdk')
  rmSync(join(w.home, 'sdk-host', 'seal-ok'))
  const main = w.runtime()
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().phase).toBe('starting')
  writeFileSync(join(w.home, 'sdk-host', 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  await w.advance(main, 2)
  expect(w.sdk.children).toHaveLength(1)
  expect(main.status()).toMatchObject({ phase: 'running' })
  expect(main.status().note).toBeUndefined()
  await main.stop()
})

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

it('with the app running and no word from it, the pane is not gone; otherwise Main’s Claude decides', async () => {
  const gone = (lock?: boolean, claude?: boolean, future = false) =>
    appPaneGone({
      bridgeAlive: () => false,
      hold: () => null,
      lock: async () => lock,
      pane: () => ({ kind: future ? 'future' : 'absent' }),
      mainClaudeUp: async () => claude,
      now: Date.now,
    })
  expect(await gone(true, false)).toBe(false)
  expect(await gone(undefined, false)).toBe(false)
  expect(await gone(false, false)).toBe(true)
  expect(await gone(false, true)).toBe(false)
  expect(await gone(false)).toBe(false)
  expect(await gone(false, false, true)).toBe(false)
})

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
    () => {},
    async () => agents.list,
  )
  const paneFile = (o: Record<string, unknown> = {}, where = app) =>
    writeFileSync(join(where, MAIN_APP_PANE_FILE), JSON.stringify({ active: 'sdk', pane_pid: 0, at: Date.now(), ...o }))
  return { w, app, agents, wiring, paneFile }
}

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

it('a cold start that waits on the takeover check does not spawn when the app’s pane file turns cli meanwhile', async () => {
  const { w, wiring, paneFile } = appWorld()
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
  await main.stop()
})

// ---- SDK Main's background tasks in the Your agent sheet (#1788): the host's file, the bridge's held snapshot, the signed Stop ----------

const bgShell = { task_id: 'bg1', task_type: 'local_bash', description: 'sleep 600' }

/** A host on a fake SDK, a real bridge beside it (a relay that passes `session.agents` on), and one background shell the SDK says is live. */
async function agentsUp() {
  const w = world('sdk')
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
  wall += 3000
  mono += 3
  child.say({ type: 'system', session_id: child.sessionId, subtype: 'background_tasks_changed', tasks: [bgShell] })
  await waitFor(() => h.bridge.ctx.mod.liveMainAgents()?.rows.length === 1, 3000, 'the bridge holds the shell')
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
    requestPath,
    stopFrame,
    result,
    down: async () => {
      clearInterval(tickBridge)
      await host.stop({ quiet: true })
      await h.stop()
    },
  }
}

it('a signed stop can target only a task in the current list', async () => {
  const u = await agentsUp()
  try {
    expect(await u.result(await u.stopFrame('unknown'))).toMatchObject({ ok: false, code: 'agent_not_found' })
    expect(existsSync(u.requestPath)).toBe(false)
    const id = await u.stopFrame('bg1')
    await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
    await u.host.tick()
    expect(await u.result(id)).toMatchObject({ ok: true })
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
const SESSION_ID = '11111111-2222-3333-4444-555555555555' // the fake child's session
/** The bridge hands Main one control at a time; a request the host dropped would hold the next one back for a minute. */
const forgetPending = (u: Up) => {
  ;(u.h.bridge.ctx.session as unknown as { mainPending?: string }).mainPending = undefined
}

/** The idle Stop: the state shows Main idle with `stop` listed; the app sends a signed stop naming the session id. */
async function idleStop(u: Up, turnId?: string) {
  u.h.bridge.optionCTick()
  const shown = await u.h.app.expectFrame(
    'session.state',
    (f) => f.state.busy !== true && f.state.capabilities.includes('stop'),
  )
  const f = await u.h.app.sendSessionControl('general', { action: 'stop', turn_id: turnId ?? shown.state.session_id })
  return { shown, id: f.control_id as string }
}

it(
  'an unsigned idle Stop or one for an outdated turn stops nothing',
  async () => {
    const u = await agentsUp()
    try {
      const take = async (seen: { epoch: string; busy: boolean; tasks: boolean; session?: string }) => {
        let asked = 0
        await takeMainControl(
          u.w.home,
          Date.now,
          () => ({ session: SESSION_ID, ...seen }),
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
        expect(u.child.stoppedTasks).toEqual([])
      }
      const requested = async () => {
        forgetPending(u)
        const { id } = await idleStop(u)
        await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
        const req = JSON.parse(readFileSync(u.requestPath, 'utf8')) as { epoch: string; frame: Record<string, unknown> }
        return { req, said: () => u.h.bridge.ctx.store.kvGet(`ctd:${id}`) ?? '' }
      }
      const { req } = await requested()
      delete req.frame.osig
      writeFileSync(u.requestPath, JSON.stringify(req))
      await take({ epoch: req.epoch, busy: false, tasks: true })
      // a good signature, but a turn began (a new epoch) before the host took it
      const moved = await requested()
      await take({ epoch: 'a-newer-epoch', busy: true, tasks: true })
      expect(JSON.parse(moved.said())).toMatchObject({ ok: false, code: 'turn_mismatch' })
      // and Main having no live task by the time the host looks: the host's own flag decides
      const none = await requested()
      await take({ epoch: none.req.epoch, busy: false, tasks: false })
      expect(JSON.parse(none.said())).toMatchObject({ ok: false, code: 'turn_mismatch' })
    } finally {
      await u.down()
    }
  },
  t(90_000),
)

it(
  'an idle Stop naming another session is refused, and a replayed one runs nothing twice',
  async () => {
    const u = await agentsUp()
    try {
      // wrong session id: the bridge refuses it, no request is written
      const wrong = await idleStop(u, 'not-the-session')
      expect(await u.result(wrong.id)).toMatchObject({ ok: false, code: 'turn_mismatch' })
      expect(existsSync(u.requestPath)).toBe(false)
      expect(u.child.stoppedTasks).toEqual([])
      // a good one runs, once
      const { id } = await idleStop(u)
      await waitFor(() => existsSync(u.requestPath), 3000, 'the idle stop request')
      const saved = readFileSync(u.requestPath, 'utf8')
      await u.host.tick()
      expect(await u.result(id)).toMatchObject({ ok: true })
      expect(u.child.stoppedTasks).toEqual(['bg1'])
      // the same signed frame put back (a replay): the control id is already taken, nothing runs
      writeFileSync(u.requestPath, saved)
      await u.host.tick()
      await u.host.tick()
      expect(u.child.stoppedTasks).toEqual(['bg1'])
    } finally {
      await u.down()
    }
  },
  t(60_000),
)

it(
  'takeMainControl refuses a tampered agent_stop, and one whose turn moved after verification',
  async () => {
    const u = await agentsUp()
    try {
      const take = async (epoch: string) => {
        const asked: string[] = []
        await takeMainControl(
          u.w.home,
          Date.now,
          () => ({ epoch, busy: false }),
          async () => {},
          () => false,
          async (task) => {
            asked.push(task)
            return true
          },
        )
        expect(asked).toEqual([])
        expect(u.child.stoppedTasks).toEqual([])
        expect(existsSync(u.requestPath)).toBe(false) // consumed: one try
      }
      const requested = async () => {
        forgetPending(u)
        const id = await u.stopFrame('bg1')
        await waitFor(() => existsSync(u.requestPath), 3000, 'the request file')
        const req = JSON.parse(readFileSync(u.requestPath, 'utf8')) as { epoch: string; frame: Record<string, unknown> }
        return { req, said: () => u.h.bridge.ctx.store.kvGet(`ctd:${id}`) ?? '' }
      }
      const { req } = await requested()
      req.frame.agent_id = 'bg2'
      writeFileSync(u.requestPath, JSON.stringify(req))
      await take(req.epoch)
      // a good signature, but Main's turn changed while the signature was being checked: nothing is stopped
      const { said } = await requested()
      await take('a-newer-epoch')
      expect(JSON.parse(said())).toMatchObject({ ok: false, code: 'turn_mismatch' })
    } finally {
      await u.down()
    }
  },
  t(60_000),
)
