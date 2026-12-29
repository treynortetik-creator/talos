// A thread's own plugin list (`threads.<id>.plugins`) at the launch: read from config.json, merged into that thread's launch signature and its
// --settings enabledPlugins, and nothing else. Main's user-scope set still reaches every thread; the channel plugins stay refused even when
// listed; a listed plugin that is not installed is skipped with an audit line. Nothing is launched.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, validateSpec, type WorkerInputs } from '../../src/supervisor/worker-spec.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import type { WorkerThread } from '../../src/worker-lifecycle/worker-types.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'

const savedPythonRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))
afterAll(cleanupReleases)

const NO_MANAGED = join(tmpdir(), 'talos-test-no-managed-settings')
/** The planner's fence refuses a case-folding temp folder (a Mac's): the launch tests run where the temp folder is case-exact. */
// a Mac's temp folder folds case, which a pane's plan refuses: here the probe says it does not
const realStat = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
afterEach(() => {
  fsProbe.stat = realStat
})

const TELEGRAM = 'telegram@claude-plugins-official'
const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-thread-plugins-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const put = (path: string, v: unknown) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v))
}
/** Main's Claude config folder with these plugins installed: `true` is switched on at user scope, `false` is installed but off. */
function claudeFiles(claudeDir: string, plugins: Record<string, boolean>) {
  const installed: Record<string, unknown> = {}
  for (const key of Object.keys(plugins)) {
    const [name, market] = key.split('@') as [string, string]
    installed[key] = [{ scope: 'user', installPath: join(claudeDir, 'plugins', 'cache', market, name, '1.0.0') }]
  }
  put(join(claudeDir, 'plugins', 'installed_plugins.json'), { version: 2, plugins: installed })
  put(join(claudeDir, 'settings.json'), {
    enabledPlugins: Object.fromEntries(Object.entries(plugins).filter(([, on]) => on)),
  })
}

describe('a thread with an MCP list and a plugin of its own that has a server', () => {
  function world() {
    const root = tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    const trip = join(userHome, 'trip')
    const claudeDir = join(userHome, '.claude')
    for (const d of [agentDir, talosHome, trip, claudeDir]) mkdirSync(d, { recursive: true })
    writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
    claudeFiles(claudeDir, { 'srv@m': false })
    put(join(claudeDir, 'plugins', 'cache', 'm', 'srv', '1.0.0', '.mcp.json'), {
      mcpServers: { s1: { command: 'true' } },
    })
    const planner = workerPlanner({
      threadFolders: () => [],
      kitVendor: sealedRelease(),
      talosHome,
      userHome,
      agentDir,
      claudeDir,
      resolveClaude: () => '/usr/bin/claude',
      mainArgs: () => ['--permission-mode=default'],
      managedDir: NO_MANAGED,
    })
    return (thread: Partial<WorkerThread>) =>
      planner({
        thread: { id: 'trip', cwd: trip, model: 'inherit', effort: null, parentCwd: null, ...thread },
        sessionId: '11111111-2222-3333-4444-555555555555',
        resume: false,
        nonce: 'ab'.repeat(16),
        baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
      })
  }
  const settingsOf = (p: ReturnType<ReturnType<typeof world>>) => {
    if ('refused' in p) throw new Error(p.refused.detail)
    return JSON.parse(p.settingsJSON)
  }

  it('the list does not name its server: the plugin stays off for this thread, as the list says (a list is about servers)', () => {
    const plan = world()
    expect(settingsOf(plan({ mcpAllow: [], threadPlugins: ['srv@m'] })).enabledPlugins['srv@m']).toBe(false)
  })
})

describe('the last check', () => {
  const inputs = (over: Partial<WorkerInputs> = {}): WorkerInputs => {
    const root = tmp()
    const agentDir = join(root, 'agent')
    const talosHome = join(root, 'talos')
    mkdirSync(agentDir)
    mkdirSync(talosHome)
    return {
      threadId: 'trip',
      sessionId: '11111111-2222-3333-4444-555555555555',
      resume: false,
      claudePath: '/usr/bin/claude',
      permissionHook: {
        script: join(talosHome, 'workers', '_hook', 'permission-relay.py'),
        python: '/usr/bin/python3',
      },
      baseEnv: { PATH: '/usr/bin', HOME: '/nohome/alex' },
      talosHome,
      agentDir,
      cwd: null,
      parentCwd: null,
      model: 'inherit',
      effort: null,
      nonce: 'ab'.repeat(16),
      permissionFlag: null,
      preamble: null,
      mcpConfigPath: null,
      main: { permissionArgs: [], defaultMode: null, mcpServers: [], denyRules: [] },
      ...over,
    }
  }
  const trustedOf = (i: WorkerInputs, cwd: string) => ({
    talosHome: i.talosHome,
    main: i.main,
    claudePath: i.claudePath,
    cwd,
    settingSources: 'user',
    outsideAgentFolder: true,
  })

  it('the build writes the thread’s plugins on and never a channel plugin, even when asked; the check passes it', () => {
    const i = inputs({ settingSources: 'user', systemPromptFile: true, threadPlugins: ['b@m', TELEGRAM] })
    const s = buildWorkerSpec(i)
    const set = JSON.parse(s.settingsJSON).enabledPlugins
    expect(set['b@m']).toBe(true)
    expect(set[TELEGRAM]).toBe(false)
    expect(() => validateSpec(s, trustedOf(i, s.cwd))).not.toThrow()
  })

  it('a settings file changed to switch a channel plugin on, or to name something that is not a plugin key, is refused', () => {
    const i = inputs({ settingSources: 'user', systemPromptFile: true, threadPlugins: ['b@m'] })
    const s = buildWorkerSpec(i)
    for (const edit of [
      (e: Record<string, boolean>) => {
        e[TELEGRAM] = true
      },
      (e: Record<string, boolean>) => {
        e['x;rm -rf'] = true
      },
      (e: Record<string, boolean>) => {
        e['telegram@other'] = true
      },
    ]) {
      const c = structuredClone(s)
      const j = JSON.parse(c.settingsJSON)
      edit(j.enabledPlugins)
      c.settingsJSON = JSON.stringify(j)
      expect(() => validateSpec(c, trustedOf(i, c.cwd))).toThrow(/^forbidden_env/)
    }
  })
})
