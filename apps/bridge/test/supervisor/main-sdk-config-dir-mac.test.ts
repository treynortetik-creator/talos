// #1811 on a Mac (the app runs Main's pane) and on a host with no pane: the folder comes from the app's login environment only, and a
// SDK start that cannot resume the conversation is NOT sent to a pane this process cannot start. Fake SDK, nothing real.
import { expect, it } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raiseMainWake } from '../../src/main-wake.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { NoPaneHost } from '../../src/supervisor/no-pane-host.ts'
import { childEnv, ID, macOf, world, X } from './config-dir-world.ts'

const MISSING = `Claude Code returned an error result: No conversation found with session ID: ${ID}`
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/** The app's heartbeat (`run/main-app-pane`) as of the world's clock: a fresh one that says it falls back, an older app's (no field), a stale one, or none. */
type Beat = 'falls-back' | 'no-field' | 'stale' | 'none'
const beat = (w: ReturnType<typeof world>, kind: Beat) => {
  if (kind === 'none') return
  const at = w.deps.wallMs() - (kind === 'stale' ? 200_000 : 0)
  mkdirSync(join(w.home, 'run'), { recursive: true })
  const fields = kind === 'no-field' ? {} : { fallback: 1 }
  writeFileSync(join(w.home, 'run/main-app-pane'), JSON.stringify({ active: 'sdk', pane_pid: 0, at, ...fields }))
}

it('a Mac: the app’s pane has X, the app lets go, and the SDK child started through MainRuntime gets X and resumes the session', async () => {
  const login = { HOME: '/home/alex', CLAUDE_CONFIG_DIR: X }
  const w = world({ login })
  w.deps.macSdk = macOf(login)
  const app = { paneUp: true }
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => !app.paneUp })
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0) // the app's pane still runs: nothing of ours starts
  app.paneUp = false
  await w.advance(main, 6)
  expect(w.sdk.children).toHaveLength(1)
  expect(childEnv(w).CLAUDE_CONFIG_DIR).toBe(X)
  expect(w.sdk.last().options.resume).toBe(ID)
  expect(main.status().phase).toBe('running')
  await main.stop()
})

it('a Mac: the folder is the login environment’s, never supervisor.json’s env (the app’s pane does not see that)', async () => {
  const login = { HOME: '/home/alex', CLAUDE_CONFIG_DIR: '/home/alex/B/.claude' }
  const w = world({ login, env: { CLAUDE_CONFIG_DIR: '/home/alex/A/.claude' } })
  w.deps.macSdk = macOf(login)
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => true })
  await main.attachOrStart(true)
  expect(childEnv(w).CLAUDE_CONFIG_DIR).toBe('/home/alex/B/.claude')
  await main.stop()
  const bare = world({ login: { HOME: '/home/alex' }, env: { CLAUDE_CONFIG_DIR: '/home/alex/A/.claude' } })
  bare.deps.macSdk = macOf({ HOME: '/home/alex' })
  const m2 = new MainRuntime(bare.home, bare.deps, bare.sdk.queryFn, undefined, { paneGone: async () => true })
  await m2.attachOrStart(true)
  expect('CLAUDE_CONFIG_DIR' in childEnv(bare)).toBe(false)
  await m2.stop()
})

for (const kind of ['falls-back', 'no-field', 'stale', 'none'] as const) {
  it(`a Mac (app heartbeat: ${kind}): "No conversation found" stops the retries and keeps Main stopped, and the bridge speaks only if a live app said it will (no pane is started here)`, async () => {
    const w = world({ initFails: MISSING })
    w.deps.macSdk = macOf({ HOME: '/home/alex' })
    const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => true })
    beat(w, kind)
    await main.attachOrStart(true)
    for (let i = 0; i < 3; i++) {
      await w.advance(main, 6)
      beat(w, kind)
      await flush()
    }
    expect(w.sdk.children).toHaveLength(1)
    expect(w.pane.launches).toHaveLength(0)
    expect(main.status().phase).toBe('stopped')
    expect(w.audit).toContain('main_sdk_resume_missing_stopped')
    const line = w.lines().find((l) => l.includes('Settings'))
    // a live app that falls back says it itself; any other app (older, gone, stale) leaves the bridge's line as it was (#1814)
    if (kind === 'falls-back') expect(line).toBeUndefined()
    else expect(line).toContain('Terminal')
    // a new owner message does not start the same failing resume again
    raiseMainWake(w.home)
    for (let i = 0; i < 2; i++) await w.advance(main, 6)
    expect(w.sdk.children).toHaveLength(1)
  })
}

it('a host with no pane (no tmux): the same, Main is not sent to a pane that cannot start', async () => {
  const w = world({ initFails: MISSING })
  w.deps.host = new NoPaneHost()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  expect(w.sdk.children).toHaveLength(1)
  expect(w.audit).toContain('main_sdk_resume_missing_stopped')
  expect(w.audit).not.toContain('main_runtime_cli_fallback')
  expect(main.status().phase).toBe('stopped')
})

// #1814: when the Mac app takes Main back to its pane after the SDK ends it for good, the bridge's own "stopped restarting" tell would say the
// opposite (start it again by hand). On a Mac the app speaks; elsewhere the bridge still does.
const crashLoop = async (mac: boolean, kind: Beat = 'falls-back') => {
  const w = world({ login: { HOME: '/home/alex' } })
  if (mac) w.deps.macSdk = macOf({ HOME: '/home/alex' })
  const told: { kind: string; reason?: string }[] = []
  w.deps.tell = (e) => told.push(e as { kind: string; reason?: string })
  const main = new MainRuntime(
    w.home,
    w.deps,
    w.sdk.queryFn,
    undefined,
    mac ? { paneGone: async () => true } : undefined,
  )
  beat(w, kind)
  await main.attachOrStart(true)
  await w.advance(main, 6)
  for (let i = 0; i < 12 && main.status().phase !== 'stopped'; i++) {
    beat(w, kind)
    w.sdk.last().exit(1)
    await flush()
    if (main.status().phase === 'stopped') break // ended by the exit itself: no time passes before the next look
    await w.advance(main, 70)
    beat(w, kind) // the app's heartbeat goes on while the supervisor runs
    await flush()
  }
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'crash_loop' })
  return told.filter((e) => e.kind === 'stopped')
}
it('a Mac whose live app said it falls back: a crash loop ends SDK Main and the bridge says nothing (the app speaks)', async () => {
  expect(await crashLoop(true)).toHaveLength(0)
})
for (const kind of ['no-field', 'stale', 'none'] as const)
  it(`a Mac with an app heartbeat that is ${kind} (an older app, a stale file, no file): the bridge tells as it always did`, async () => {
    expect(await crashLoop(true, kind)).toEqual([{ kind: 'stopped', reason: 'crash_loop' }])
  })
it('not a Mac: the same crash loop is still told by the bridge', async () => {
  expect(await crashLoop(false)).toEqual([{ kind: 'stopped', reason: 'crash_loop' }])
})
