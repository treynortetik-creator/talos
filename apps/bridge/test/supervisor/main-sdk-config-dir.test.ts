// #1811: Main's SDK child runs under the Claude config folder the CLI Main uses (CLAUDE_CONFIG_DIR), never the default one; a switch
// that cannot establish the same folder is refused before the pane is stopped; "No conversation found" is not retried and Main
// falls back to the CLI where a pane can run. A fake SDK and a fake pane host: nothing here starts a real claude.
import { expect, it } from 'bun:test'
import { classifyClaudeStartError } from '../../src/sdk-thread/start-errors.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { PtyHostError } from '../../src/supervisor/tmux-host.ts'
import { childEnv, flush, ID, macOf, world, X } from './config-dir-world.ts'
import { agentProcess, READY } from './fake-main-host.ts'

it('a Mac whose CLI Main runs with CLAUDE_CONFIG_DIR=X starts the SDK child with X and resumes the same session', async () => {
  const login = { HOME: '/home/alex', CLAUDE_CONFIG_DIR: X, ANTHROPIC_BASE_URL: 'https://example.invalid' }
  const w = world({ login })
  w.deps.macSdk = macOf(login)
  const host = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await host.start()
  expect(host.status().phase).toBe('running')
  expect(childEnv(w).CLAUDE_CONFIG_DIR).toBe(X)
  expect(w.sdk.last().options.resume).toBe(ID)
  // the rest of the login environment stays out (MAIN_LOGIN_ENV's intent)
  expect(childEnv(w).ANTHROPIC_BASE_URL).toBeUndefined()
  await host.stop()
})

it('no CLAUDE_CONFIG_DIR on the CLI side: none on the SDK child, whatever the bridge’s own environment holds', async () => {
  const was = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = '/home/alex/bridge-own/.claude'
  try {
    const login = { HOME: '/home/alex' }
    const w = world({ login })
    w.deps.macSdk = macOf(login)
    const host = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
    await host.start()
    expect(host.status().phase).toBe('running')
    expect('CLAUDE_CONFIG_DIR' in childEnv(w)).toBe(false)
    await host.stop()
    // a host with no app (Linux): the login shell's value is not Main's either; only the settings' env can name one
    const l = world({ login: { CLAUDE_CONFIG_DIR: X } })
    const linux = new MainSdkHost(l.deps, l.home, l.sdk.queryFn)
    await linux.start()
    expect('CLAUDE_CONFIG_DIR' in childEnv(l)).toBe(false)
    await linux.stop()
  } finally {
    if (was === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = was
  }
})

it('a Mac’s folder that is not a full path is passed through unchanged: the pane and the child both run in the agent folder', async () => {
  const login = { HOME: '/home/alex', CLAUDE_CONFIG_DIR: 'Dante/.claude' }
  const w = world({ login })
  w.deps.macSdk = macOf(login)
  const host = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await host.start()
  expect(host.status().phase).toBe('running')
  expect(childEnv(w).CLAUDE_CONFIG_DIR).toBe('Dante/.claude')
  await host.stop()
})

async function cliMain(w: ReturnType<typeof world>) {
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  await w.advance(main, 10)
  await main.tick()
  expect(main.status().phase).toBe('running')
  return main
}

it('refuses a switch to the SDK whose folder differs from the pane’s, before the pane is stopped, and says why once', async () => {
  const w = world({ runtime: 'cli', env: { CLAUDE_CONFIG_DIR: X } })
  const main = await cliMain(w)
  expect(w.pane.launches).toHaveLength(1)
  // the settings no longer name the folder the running pane has: the SDK child would get another one
  delete w.cfg.env
  w.cfg.main = { runtime: 'sdk' }
  w.save()
  w.pane.rows = READY
  for (let i = 0; i < 3; i++) await w.advance(main, 6)
  expect(w.pane.closed).toBe(0)
  expect(w.sdk.children).toHaveLength(0)
  expect(main.status().phase).toBe('running')
  expect(w.lines().filter((l) => l.includes('Claude config folder'))).toHaveLength(1)
  expect(w.lines().join(' ')).toContain(X)
  expect(w.audit).toContain('main_sdk_switch_refused')
})

it('refuses a switch when the pane’s own environment cannot be known (a guess is not the folder it runs under)', async () => {
  const w = world({ runtime: 'cli' })
  w.deps.processEnv = () => null // an adopted pane: its environment is read from the process, and that fails here
  w.pane.failNext = new PtyHostError('already_running', 'session agent already runs')
  w.pane.attached = agentProcess()
  w.pane.markers.session = ID
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  await w.advance(main, 10)
  expect(main.status().phase).toBe('running')
  expect(main.launchEnv()?.known).toBe(false)
  w.cfg.main = { runtime: 'sdk' }
  w.save()
  for (let i = 0; i < 3; i++) await w.advance(main, 6)
  expect(w.pane.closed).toBe(0)
  expect(w.sdk.children).toHaveLength(0)
  expect(w.lines().join(' ')).toContain('Claude config folder')
})

it('“No conversation found” from the SDK start is classified not retryable', () => {
  const said = 'Claude Code returned an error result: No conversation found with session ID: abc'
  expect(classifyClaudeStartError(new Error(said), '', false)?.retry).toBe(false)
  expect(classifyClaudeStartError(new Error('the process exited'), `${said}\n`, false)?.retry).toBe(false)
  expect(classifyClaudeStartError(new Error('boom'), '', false)).toBeUndefined()
})

it('“No conversation found” on init is not retried: Main falls back to the CLI pane with the same session', async () => {
  const said = `Claude Code returned an error result: No conversation found with session ID: ${ID}`
  const w = world({ runtime: 'sdk', initFails: said })
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  for (let i = 0; i < 4; i++) {
    await w.advance(main, 6)
    await flush()
  }
  expect(w.sdk.children).toHaveLength(1) // one try, no retry
  expect(w.audit).not.toContain('main_sdk_init_failed')
  expect(w.pane.launches).toHaveLength(1)
  expect(w.pane.launches[0]?.launch.argv).toContain(`--resume=${ID}`)
  expect(main.status().phase).toBe('running')
})

it('the owner is told again when a refused switch is wanted a second time (the refusal is forgotten once it is not wanted)', async () => {
  const w = world({ runtime: 'cli', env: { CLAUDE_CONFIG_DIR: X } })
  const main = await cliMain(w)
  delete w.cfg.env
  w.cfg.main = { runtime: 'sdk' }
  w.save()
  for (let i = 0; i < 2; i++) await w.advance(main, 6)
  const said = () => w.lines().filter((l) => l.includes('Claude config folder')).length
  expect(said()).toBe(1)
  w.cfg.main = { runtime: 'cli' }
  w.save()
  await w.advance(main, 6)
  w.cfg.main = { runtime: 'sdk' }
  w.save()
  for (let i = 0; i < 2; i++) await w.advance(main, 6)
  expect(said()).toBe(2)
  expect(w.pane.closed).toBe(0)
})
