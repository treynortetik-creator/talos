// The restart check's reads (restart-wiring.ts): the claude program is looked for on the PATH Main's own start uses, not the
// supervisor service's bare one (systemd gives a service /usr/bin:/bin, where a login shell's PATH holds ~/.local/bin).

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MainLaunchConfig } from '@talos-app/protocol'
import { writeAgentRequest } from '../../src/agent-recover.ts'
import { restartActorWiring, restartInputs } from '../../src/supervisor/restart-wiring.ts'

const BARE = { PATH: '/usr/bin:/bin' }
const LOGIN = { PATH: '/nohome/alex/.local/bin:/usr/bin:/bin' }
const cfg = {
  agentDir: '/nohome/alex/agent',
  claudePath: 'auto',
  args: [],
  env: {},
  autoConfirmRestart: false,
} as unknown as MainLaunchConfig

// a claude that is only in the login shell's PATH, as a user install is
const resolveClaude = (_p: string, env: Record<string, string>) =>
  (env.PATH ?? '').split(':').includes('/nohome/alex/.local/bin') ? '/nohome/alex/.local/bin/claude' : null

const base = {
  readCfg: () => cfg,
  main: { status: () => ({ sessionId: null }), launchEnv: () => null } as never,
  host: { clientActivities: async () => [] },
  resolveClaude,
  env: () => BARE,
}

describe('the claude check uses the PATH Main starts with', () => {
  it('a claude on the login PATH only is found: no false claude_path_changed', async () => {
    const r = await restartInputs({ ...base, claudeEnv: () => LOGIN } as never)
    expect(r.claudeFound).toBe(true)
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
      holdsLock: () => true,
      firstStartRuns: () => false,
      startRuns: () => false,
      home,
      userHome: '/nohome/alex',
      audit: () => {},
      main: {
        status: () => ({ sessionId: null, ...(paneRunBy ? { paneRunBy } : {}), restarts: [] }),
        launchEnv: () => null,
        stop: async () => {},
        start: async () => {},
      } as never,
      host: { clientActivities: async () => [] },
      stoppedFlag: join(home, 'supervisor-stopped'),
      readConfig: () => cfg,
      resolveClaude,
      loginEnv: { current: () => null },
      extras: () => undefined,
      pinnedKey: () => undefined,
      closeBridge: async () => {},
      reviveBridge: async () => {},
      appTakesMain: async () => false,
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

describe('is the app’s pane up after it took Main over (#2426)', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })
  it('through restartActorWiring: a failed start is recorded as stalled only when no app takes Main', async () => {
    for (const takes of [true, false]) {
      const home = mkdtempSync(join(tmpdir(), 'talos-rw-'))
      dirs.push(home)
      let phase = 'running'
      const actor = restartActorWiring({
        holdsLock: () => true,
        firstStartRuns: () => false,
        startRuns: () => false,
        home,
        userHome: '/nohome/alex',
        audit: () => {},
        main: {
          status: () => ({ sessionId: null, phase, restarts: [] }),
          launchEnv: () => ({ env: LOGIN, known: true }),
          stop: async () => {
            phase = 'stopped'
          },
          start: async () => {},
        } as never,
        host: { clientActivities: async () => [] },
        stoppedFlag: join(home, 'supervisor-stopped'),
        readConfig: () => ({ ...cfg, agentDir: home }),
        resolveClaude,
        loginEnv: { current: () => null },
        extras: () => undefined,
        pinnedKey: () => undefined,
        closeBridge: async () => {},
        reviveBridge: async () => {},
        appTakesMain: async () => takes,
      })
      writeAgentRequest(home, 'req1', Date.now() + 1000)
      for (let i = 0; i < 4; i++) await actor.tick()
      expect(phase).toBe('stopped') // it was acted on
      const last = JSON.parse(readFileSync(join(home, 'main-restart-check.json'), 'utf8')).last
      if (takes) expect(last).toBeUndefined()
      else expect(last).toMatchObject({ control_id: 'req1', outcome: 'stalled' })
    }
  })
})
