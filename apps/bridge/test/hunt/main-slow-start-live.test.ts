// A long conversation can take minutes to load. The Mac app reads run/main-sdk-live to know SDK Main is there, and starts its own pane
// once the stamp has stopped moving, so the stamp must keep moving while the start waits.
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fakeSdkQuery } from '@talos-app/testkit'
import { desktopJsonPath } from '../../src/app-managed.ts'
import type { Clock } from '../../src/clock.ts'
import { MAIN_LIVE_FILE, STAMP_MAX_AGE_MS, stampAge } from '../../src/main-wake.ts'
import { folderHash, profileFile } from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { readSupervisorConfig } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { macMainHost } from '../../src/supervisor/main-mac-host.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { FakeHost } from '../supervisor/fake-main-host.ts'

const ID = '11111111-2222-3333-4444-555555555555'
const hostWas = superviseHost.platform
const roots: string[] = []
beforeEach(() => {
  superviseHost.platform = 'darwin'
})
afterEach(() => {
  superviseHost.platform = hostWas
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/** The Mac app's own home with Main on the SDK, and the facts the app writes for a start. */
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-slowstart-')))
  roots.push(root)
  const userHome = join(root, 'user')
  const home = join(userHome, '.config', 'talos', 'app')
  const agent = join(root, 'agent')
  const facts = join(home, 'sdk-host')
  const desktop = desktopJsonPath(userHome)
  for (const d of [agent, join(facts, 'sandbox'), dirname(desktop)]) mkdirSync(d, { recursive: true })
  const setRuntime = (runtime: 'cli' | 'sdk') => writeFileSync(desktop, JSON.stringify({ main: { runtime } }))
  setRuntime('sdk')
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({ agent_dir: agent, claude_path: process.execPath, args: [], session: { id: ID } }),
  )
  writeFileSync(join(facts, 'login-env.json'), JSON.stringify({ HOME: userHome, PATH: '/usr/bin:/bin' }), {
    mode: 0o600,
  })
  writeFileSync(join(facts, 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  writeFileSync(
    profileFile(home, folderHash(agent)),
    JSON.stringify({ folder: agent, sandbox: { enabled: false }, env: {} }),
  )
  const sdk = fakeSdkQuery({})
  const clock = { s: 100 }
  const macSdk = macMainHost({ home, audit: () => {} })
  const deps: MainDeps = {
    host: new FakeHost(),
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
    sessionSaved: () => false,
    random: () => 0,
    now: () => clock.s,
    wallMs: () => clock.s * 1000,
    isDir: () => true,
    audit: () => {},
    publish: () => {},
    macSdk,
  }
  const runtime = (queryFn: SdkQueryFn = sdk.queryFn) =>
    new MainRuntime(home, deps, queryFn, undefined, { paneGone: async () => true })
  return { home, sdk, deps, clock, setRuntime, runtime }
}

it('the live file stays fresh while Main’s start waits for a long conversation to load', async () => {
  const w = world()
  // the start's own clock: timers fire only when the test moves it, together with the wall clock the stamp is read on
  const timers = new Map<number, { at: number; fn: () => void }>()
  let next = 0
  const clock: Clock = {
    now: () => w.clock.s * 1000,
    setTimeout: (fn, ms) => {
      timers.set(++next, { at: w.clock.s * 1000 + ms, fn })
      return next
    },
    clearTimeout: (h) => void timers.delete(h as number),
  }
  const loaded = Promise.withResolvers<void>()
  const main = w.runtime((o) => {
    o.options?.spawnClaudeCodeProcess?.({
      command: 'sleep',
      args: ['30'],
      env: {},
      signal: new AbortController().signal,
    })
    const child = w.sdk.queryFn(o)
    const init = child.initializationResult.bind(child)
    child.initializationResult = () => loaded.promise.then(init)
    return child
  })
  ;(main as unknown as { sdk: { initWait: { clock: Clock; ms: number } } }).sdk.initWait = { clock, ms: 15 * 60_000 }
  const starting = main.attachOrStart(true)
  try {
    while (w.sdk.children.length === 0) await flush()
    const live = () => JSON.parse(readFileSync(join(w.home, MAIN_LIVE_FILE), 'utf8')) as { pid: number; at: number }
    const pid = live().pid
    expect(pid).toBe(main.status().panePid as number)
    // two minutes of loading, with the supervisor's once-a-second look (one per 10 s here)
    for (let i = 0; i < 12; i++) {
      w.clock.s += 10
      for (const [id, x] of [...timers])
        if (x.at <= w.clock.s * 1000) {
          timers.delete(id)
          x.fn()
        }
      void main.tick()
      await flush()
      expect(main.status().phase).toBe('starting')
      expect({ pid: live().pid, stamp: stampAge(live().at, w.clock.s * 1000, STAMP_MAX_AGE_MS) }).toEqual({
        pid,
        stamp: 'fresh',
      })
    }
  } finally {
    loaded.resolve()
    await starting
  }
  expect(main.status().phase).toBe('running')
  expect(timers.size).toBe(0) // nothing keeps ticking once the start is over
  await main.stop({ quiet: true })
})
