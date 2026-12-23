// Main's lifecycle on a fake terminal host and a fake clock. The "agent" is a real process in its own group (so the group
// signalling is real), and its exit is reported the way the tmux host reports one.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { MainLaunchConfig, MainStatus } from '@talos-app/protocol'
import { buildMainEnv } from '../../src/supervisor/launch-env.ts'
import { MainSupervisor } from '../../src/supervisor/main.ts'
import { followMainMode, rememberMainMode, restoredPaneArgs } from '../../src/supervisor/main-permission-state.ts'
import { groupAlive, systemIdentity } from '../../src/supervisor/proc.ts'

import { agentProcess, cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

afterEach(cleanFakeMainHosts)

function setup(cfgOver: Partial<MainLaunchConfig> = {}, loginEnv: Record<string, string> = {}) {
  const host = new FakeHost()
  let t = 1000
  const cfg: MainLaunchConfig = {
    agentDir: '/agent',
    claudePath: 'auto',
    args: ['--dangerously-load-development-channels', 'server:talos-app', '--continue'],
    env: {},
    host: 'tmux',
    autoRestart: true,
    autoConfirmRestart: true,
    startOnLaunch: true,
    session: { id: null, previousIds: [] },
    ...cfgOver,
  }
  const audit: string[] = []
  let configError: string | null = null
  const emptyIds = new Set<string>()
  const told: Array<{ kind: string; [k: string]: unknown }> = []
  let seenEnv: Record<string, string> | undefined
  let bridge:
    | {
        mode: string
        pid: number
        updated_at: string
        relay?: { connected: boolean }
        unseen_oldest_at?: string | null
      }
    | undefined
  let claudeThere = true
  let status: MainStatus | undefined
  const sup = new MainSupervisor({
    host,
    identity: systemIdentity,
    session: 'agent',
    config: () => (configError ? { error: configError } : cfg),
    saveSessionId: (id) => {
      cfg.session = { id, previousIds: cfg.session.previousIds }
    },
    loginEnv: () => ({ PATH: '/usr/bin:/bin', HOME: '/home/alex', CLAUDECODE: '1', ...loginEnv }),
    resolveClaude: (p) => (p === 'missing' || !claudeThere ? null : '/usr/bin/claude'),
    isDir: (p) => p === '/agent',
    newSessionId: () => '11111111-2222-3333-4444-555555555555',
    now: () => t,
    wallMs: () => t * 1000,
    random: () => 0,
    publish: (s) => {
      status = s
    },
    audit: (e) => audit.push(e),
    readBridgeStatus: () => bridge,
    sessionSaved: (_dir, id, env) => {
      seenEnv = env
      // a new id this test made has no transcript yet, like 'never-typed'
      return id !== 'never-typed' && !id.startsWith('11111111')
    },
    conversationEmpty: (_dir, id) => emptyIds.has(id),
    tell: (e) => told.push(e as { kind: string }),
    mcpLogReason: () => 'talos-app: Connection closed',
  })
  return {
    host,
    sup,
    cfg,
    audit,
    status: () => status as MainStatus,
    setConfigError: (e: string | null) => {
      configError = e
    },
    emptyIds,
    told,
    seenEnv: () => seenEnv,
    setClaude: (there: boolean) => {
      claudeThere = there
    },
    /** The bridge writes its status: from `pid` (default Main's own, the leader of its group), stamped at clock + `ageS` ago. */
    bridgeWrites: (
      over: Partial<{
        mode: string
        pid: number
        ageS: number
        connected: boolean
        unseenAgoS: number | null
      }> = {},
    ) => {
      bridge = {
        mode: over.mode ?? 'live',
        pid: over.pid ?? (host.pid as number),
        updated_at: new Date((t - (over.ageS ?? 0)) * 1000).toISOString(),
        relay: { connected: over.connected ?? true },
        unseen_oldest_at:
          over.unseenAgoS === undefined || over.unseenAgoS === null
            ? null
            : new Date((t - over.unseenAgoS) * 1000).toISOString(),
      }
    },
    advance: async (s: number) => {
      t += s
      await sup.tick()
    },
    /** The wall clock, in seconds. */
    wallS: () => t,
  }
}

/** Ticks (no time passes) until Main is in `phase`: a cleanup finishes on a tick, as it does in production. */
const settle = async (x: { advance: (s: number) => Promise<void>; status: () => MainStatus }, phase: string) => {
  const end = Date.now() + 5_000
  while (x.status().phase !== phase) {
    if (Date.now() > end) throw new Error(`still ${x.status().phase}, not ${phase}`)
    await x.advance(0)
    await new Promise((r) => setTimeout(r, 20))
  }
}

const until = async (f: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('Main on Linux: starting', () => {
  it('a cold start with no session owns a new id, strips session flags, and gives Main its whole environment', async () => {
    const x = setup()
    await x.sup.start()
    const l = x.host.launches[0]
    expect(l?.how).toBe('start')
    expect(l?.launch.argv).toEqual([
      '/usr/bin/claude',
      '--dangerously-load-development-channels',
      'server:talos-app',
      '--session-id=11111111-2222-3333-4444-555555555555',
    ])
    expect(x.cfg.session.id).toBe('11111111-2222-3333-4444-555555555555')
    expect(l?.launch.env).toMatchObject({
      TALOS_APP_BRIDGE: '1',
      MCP_PROTOCOL_NEGOTIATION: 'legacy',
      PATH: '/usr/bin:/bin',
    })
    expect(l?.launch.env.CLAUDECODE).toBeUndefined() // an inherited marker never reaches Main
    expect(x.host.markers.session).toBe('11111111-2222-3333-4444-555555555555')
    expect(x.status().phase).toBe('starting')
  })
  it('adopts a Main that outlived the last supervisor; a pane of another conversation restarts cold', async () => {
    const x = setup({ session: { id: 'abc', previousIds: [] } })
    x.host.attached = agentProcess()
    x.host.markers.session = 'other'
    await x.sup.attachOrStart(true)
    expect(x.status()).toMatchObject({ phase: 'running', panePid: x.host.attached })
    expect(x.host.launches).toHaveLength(0)
    x.host.exit()
    await settle(x, 'waiting_to_restart')
    await x.advance(3)
    expect(x.host.launches[0]?.how).toBe('start')
  })
})

describe('Main on Linux: exits and restarts', () => {
  it('five restarts in fifteen minutes is a crash loop: the sixth exit stops', async () => {
    const x = setup({ session: { id: 'abc', previousIds: [] } })
    await x.sup.start()
    for (let i = 0; i < 5; i++) {
      x.host.exit()
      await settle(x, 'waiting_to_restart')
      await x.advance(61)
      expect(x.status().phase).toBe('starting')
    }
    x.host.exit()
    await settle(x, 'stopped')
    expect(x.status().stopReason).toBe('crash_loop')
  })
  it('the owner’s stop ends the group and the session, and nothing restarts', async () => {
    const x = setup({ session: { id: 'abc', previousIds: [] } })
    await x.sup.start()
    const pid = x.host.pid as number
    await x.sup.stop()
    await until(() => !groupAlive(pid))
    await x.advance(1)
    expect(x.status()).toMatchObject({ phase: 'stopped', stopReason: 'user' })
    expect(x.host.closed).toBe(1)
    x.host.exit()
    await x.advance(100)
    expect(x.host.launches).toHaveLength(1)
  })
})

describe('Main on Linux: what the Mac review found, not carried over', () => {
  it('Main’s environment is the Mac’s: the owner’s settings stay, worker switches and terminal variables go', () => {
    const env = buildMainEnv(
      {
        PATH: '/usr/bin',
        PWD: '/x',
        SHLVL: '2',
        _: '/usr/bin/env',
        TERM: 'xterm-kitty',
        TERM_PROGRAM: 'kitty',
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'leak',
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
        TELEGRAM_STATE_DIR: '/home/alex/.config/talos/app/workers/_nochannel',
        TALOS_APP_BRIDGE: '0',
      },
      {
        CLAUDE_CODE_EFFORT_LEVEL: 'high',
        CLAUDE_CODE_DISABLE_FAST_MODE: '1',
        CLAUDE_EFFORT: 'max',
        CLAUDE_CODE_SESSION_ID: 'refused',
        TALOS_APP_BRIDGE: '0',
        TELEGRAM_STATE_DIR: '/home/alex/tg',
      },
    )
    expect(env).toEqual({
      PATH: '/usr/bin',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      CLAUDE_CODE_EFFORT_LEVEL: 'high',
      CLAUDE_CODE_DISABLE_FAST_MODE: '1',
      CLAUDE_EFFORT: 'max',
      TELEGRAM_STATE_DIR: '/home/alex/tg',
      TALOS_APP_BRIDGE: '1',
      MCP_PROTOCOL_NEGOTIATION: 'legacy',
    })
  })
})

describe('Main on Linux: another session, and a Main that stops answering', () => {
  it('the owner’s narrower mode follows a session id the pane reports after /clear, so a restart is not Bypass all', async () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-panemode-'))
    try {
      const a = '11111111-aaaa-bbbb-cccc-000000000001'
      const b = '22222222-3333-4444-5555-666666666666'
      const args = ['--permission-mode', 'bypassPermissions']
      const x = setup({ session: { id: a, previousIds: [] }, args }, { TALOS_APP_HOME: home })
      const d = (x.sup as unknown as { d: Record<string, unknown> }).d
      d.paneModeFollow = (dir: string, env: Record<string, string>, from: string, to: string) =>
        followMainMode(resolve(dir, env.TALOS_APP_HOME ?? '/nowhere'), from, to, { audit: () => {} })
      d.listAgents = async () => [{ kind: 'interactive', pid: x.host.pid, sessionId: b, status: 'idle', cwd: '/agent' }]
      rememberMainMode(home, a, 'default') // the owner narrowed Main to Ask me under session A
      await x.sup.start()
      await x.advance(1)
      await new Promise((r) => setTimeout(r, 30))
      await x.advance(0)
      expect(x.cfg.session.id).toBe(b)
      const env = { TALOS_APP_HOME: home }
      const next = restoredPaneArgs(home, b, args, '/agent', env, () => {})
      expect(next).toEqual(['--permission-mode=default'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
