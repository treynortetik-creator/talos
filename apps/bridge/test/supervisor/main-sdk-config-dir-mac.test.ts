// #1811 on a Mac (the app runs Main's pane) and on a host with no pane: the folder comes from the app's login environment only, and a
// SDK start that cannot resume the conversation is NOT sent to a pane this process cannot start. Fake SDK, nothing real.
import { expect, it } from 'bun:test'
import { raiseMainWake } from '../../src/main-wake.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { NoPaneHost } from '../../src/supervisor/no-pane-host.ts'
import { childEnv, ID, macOf, world, X } from './config-dir-world.ts'

const MISSING = `Claude Code returned an error result: No conversation found with session ID: ${ID}`
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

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

it('a Mac: "No conversation found" stops the retries and keeps Main stopped, with a line that points at Settings (no pane is started)', async () => {
  const w = world({ initFails: MISSING })
  w.deps.macSdk = macOf({ HOME: '/home/alex' })
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn, undefined, { paneGone: async () => true })
  await main.attachOrStart(true)
  for (let i = 0; i < 3; i++) {
    await w.advance(main, 6)
    await flush()
  }
  expect(w.sdk.children).toHaveLength(1)
  expect(w.pane.launches).toHaveLength(0)
  expect(main.status().phase).toBe('stopped')
  expect(w.audit).toContain('main_sdk_resume_missing_stopped')
  const line = w.lines().find((l) => l.includes('Settings')) ?? ''
  expect(line).toContain('Terminal')
  // a new owner message does not start the same failing resume again
  raiseMainWake(w.home)
  for (let i = 0; i < 2; i++) await w.advance(main, 6)
  expect(w.sdk.children).toHaveLength(1)
})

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
