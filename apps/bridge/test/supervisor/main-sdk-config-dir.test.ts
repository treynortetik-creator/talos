// #1811: Main's SDK child runs under the Claude config folder the CLI Main uses (CLAUDE_CONFIG_DIR), never the default one; a switch
// that cannot establish the same folder is refused before the pane is stopped; "No conversation found" is not retried and Main
// falls back to the CLI where a pane can run. A fake SDK and a fake pane host: nothing here starts a real claude.
import { expect, it } from 'bun:test'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { childEnv, ID, macOf, world, X } from './config-dir-world.ts'

it('a Mac whose CLI Main runs with CLAUDE_CONFIG_DIR=X starts the SDK child with X and resumes the same session', async () => {
  const login = { HOME: '/nohome/alex', CLAUDE_CONFIG_DIR: X, ANTHROPIC_BASE_URL: 'https://example.invalid' }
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
  process.env.CLAUDE_CONFIG_DIR = '/nohome/alex/bridge-own/.claude'
  try {
    const login = { HOME: '/nohome/alex' }
    const w = world({ login })
    w.deps.macSdk = macOf(login)
    const host = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
    await host.start()
    expect(host.status().phase).toBe('running')
    expect('CLAUDE_CONFIG_DIR' in childEnv(w)).toBe(false)
    await host.stop()
  } finally {
    if (was === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = was
  }
})
