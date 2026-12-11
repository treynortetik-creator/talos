// The restart check's reads (restart-wiring.ts): the claude program is looked for on the PATH Main's own start uses, not the
// supervisor service's bare one (systemd gives a service /usr/bin:/bin, where a login shell's PATH holds ~/.local/bin).

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MainLaunchConfig } from '@talos-app/protocol'
import { writeAgentRequest } from '../../src/agent-recover.ts'
import { restartActorWiring, restartInputs } from '../../src/supervisor/restart-wiring.ts'

const BARE = { PATH: '/usr/bin:/bin' }
const LOGIN = { PATH: '/home/alex/.local/bin:/usr/bin:/bin' }
const cfg = {
  agentDir: '/home/alex/agent',
  claudePath: 'auto',
  args: [],
  env: {},
  autoConfirmRestart: false,
} as unknown as MainLaunchConfig

// a claude that is only in the login shell's PATH, as a user install is
const resolveClaude = (_p: string, env: Record<string, string>) =>
  (env.PATH ?? '').split(':').includes('/home/alex/.local/bin') ? '/home/alex/.local/bin/claude' : null

const base = {
  readCfg: () => cfg,
  main: { status: () => ({ sessionId: null }), launchEnv: () => null } as never,
  host: { clientActivities: async () => [] },
  configPath: '/nonexistent/supervisor.json',
  resolveClaude,
  env: () => BARE,
}

describe('the claude check uses the PATH Main starts with', () => {
  it('a claude on the login PATH only is found: no false claude_path_changed', async () => {
    const r = await restartInputs({ ...base, claudeEnv: () => LOGIN } as never)
    expect(r.claudeFound).toBe(true)
  })
  it('a claude on neither PATH is still not found', async () => {
    const r = await restartInputs({
      ...base,
      resolveClaude: () => null,
      claudeEnv: () => LOGIN,
    } as never)
    expect(r.claudeFound).toBe(false)
  })
  it('with no login environment known yet it falls back to the service’s own (as before)', async () => {
    const r = await restartInputs({ ...base, claudeEnv: () => null } as never)
    expect(r.claudeFound).toBe(false)
  })
})

describe('through restartActorWiring: Main’s own launch environment first, then the login cache, then the service’s own', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })
  function inputsWith(o: {
    launch: { env: Record<string, string>; known: boolean } | null
    cache: Record<string, string> | null
  }) {
    const home = mkdtempSync(join(tmpdir(), 'talos-rw-'))
    dirs.push(home)
    const actor = restartActorWiring({
      home,
      userHome: '/home/alex',
      audit: () => {},
      main: { status: () => ({ sessionId: null }), launchEnv: () => o.launch } as never,
      host: { clientActivities: async () => [] },
      stoppedFlag: join(home, 'supervisor-stopped'),
      configPath: join(home, 'supervisor.json'),
      readConfig: () => cfg,
      resolveClaude,
      loginEnv: { current: () => o.cache },
      extras: () => undefined,
      pinnedKey: () => undefined,
    })
    return (actor as unknown as { d: { inputs: () => Promise<{ claudeFound: boolean }> } }).d.inputs()
  }
  it('Main’s started environment wins over a stale cache', async () => {
    const r = await inputsWith({ launch: { env: LOGIN, known: true }, cache: BARE })
    expect(r.claudeFound).toBe(true)
  })
  it('a guessed (unknown) launch environment is not used: the cache is', async () => {
    expect((await inputsWith({ launch: { env: BARE, known: false }, cache: LOGIN })).claudeFound).toBe(true)
    expect((await inputsWith({ launch: null, cache: LOGIN })).claudeFound).toBe(true)
  })
  it('neither known: the service’s own PATH (no ~/.local/bin in it here)', async () => {
    expect((await inputsWith({ launch: null, cache: null })).claudeFound).toBe(false)
  })
})

describe('who takes agent-request.json (#1415)', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })
  const taken = async (paneRunBy: 'app' | undefined) => {
    const home = mkdtempSync(join(tmpdir(), 'talos-rw-'))
    dirs.push(home)
    const actor = restartActorWiring({
      home,
      userHome: '/home/alex',
      audit: () => {},
      main: {
        status: () => ({ sessionId: null, ...(paneRunBy ? { paneRunBy } : {}), restarts: [] }),
        launchEnv: () => null,
        stop: async () => {},
        start: async () => {},
      } as never,
      host: { clientActivities: async () => [] },
      stoppedFlag: join(home, 'supervisor-stopped'),
      configPath: join(home, 'supervisor.json'),
      readConfig: () => cfg,
      resolveClaude,
      loginEnv: { current: () => null },
      extras: () => undefined,
      pinnedKey: () => undefined,
    })
    writeAgentRequest(home, 'req1', Date.now() + 1000)
    await actor.tick()
    return !existsSync(join(home, 'agent-request.json'))
  }
  it('the app runs the pane (Mac, cli runtime): the helper leaves the request for the app to read', async () => {
    expect(await taken('app')).toBe(false)
  })
  it('this supervisor runs Main (SDK runtime, or Linux): it takes the request', async () => {
    expect(await taken(undefined)).toBe(true)
  })
})
