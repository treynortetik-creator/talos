// A thread's own plugin list (`threads.<id>.plugins`) at the launch: read from config.json, merged into that thread's launch signature and its
// --settings enabledPlugins, and nothing else. Main's user-scope set still reaches every thread; the channel plugins stay refused even when
// listed; a listed plugin that is not installed is skipped with an audit line. Nothing is launched.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerConfigReaders } from '../../src/supervisor/worker-config.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, validateSpec, type WorkerInputs } from '../../src/supervisor/worker-spec.ts'
import { dedicatedThreads, workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { compareLaunch, launchedRecord, wantedLaunch } from '../../src/worker-lifecycle/worker-launch.ts'
import type { WorkerThread } from '../../src/worker-lifecycle/worker-types.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'

const savedPythonRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))
afterAll(cleanupReleases)

const NO_MANAGED = join(tmpdir(), 'talos-test-no-managed-settings')
/** The planner's fence refuses a case-folding temp folder (a Mac's): the launch tests run where the temp folder is case-exact. */
const TMP_FOLDS = foldsCase(realpathSync(tmpdir()))
const onCaseExactTmp = it.skipIf(TMP_FOLDS) // skip: the fence refuses a case-folding temp folder (a Mac's), as in worker-spec.test.ts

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

const dedicated = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  kind: 'agent',
  session: 'dedicated',
  session_opts: { cwd: `/home/alex/${id}` },
  ...extra,
})
const config = (threads: unknown[]) => ({
  default_thread: 'general',
  dedicated: { enabled: true },
  threads: [{ id: 'general', kind: 'fixed' }, ...threads],
})

describe('the config reading', () => {
  it('a thread’s own list is on its launch entry; a thread without one, and a list that cannot be read, have none', () => {
    const got = dedicatedThreads(
      config([
        dedicated('trip', { plugins: ['b@m', 'c@m'] }),
        dedicated('work'),
        dedicated('odd', { plugins: 'nope' }),
        dedicated('worse', { plugins: ['a b@m'] }),
      ]),
      '/home/alex/agent',
    )
    const of = (id: string) => got?.find((t) => t.id === id)
    expect(of('trip')?.threadPlugins).toEqual(['b@m', 'c@m'])
    expect(of('work')).not.toHaveProperty('threadPlugins')
    expect(of('odd')).not.toHaveProperty('threadPlugins')
    expect(of('worse')).not.toHaveProperty('threadPlugins')
  })

  it('a sub-thread has its own list too, and takes none from its parent', () => {
    const got = dedicatedThreads(
      config([
        dedicated('work', { plugins: ['p@m'] }),
        dedicated('kid', { parent_id: 'work', plugins: ['k@m'], session_opts: { cwd: '/home/alex/work/kid' } }),
        dedicated('kid2', { parent_id: 'work', session_opts: { cwd: '/home/alex/work/kid2' } }),
      ]),
      '/home/alex/agent',
    )
    expect(got?.find((t) => t.id === 'kid')?.threadPlugins).toEqual(['k@m'])
    expect(got?.find((t) => t.id === 'kid2')).not.toHaveProperty('threadPlugins')
  })
})

describe('the launch signature of each thread', () => {
  function readers(plugins: Record<string, boolean>, threads: unknown[]) {
    const home = tmp()
    const claudeDir = join(home, 'claude')
    claudeFiles(claudeDir, plugins)
    const write = (t: unknown[]) => writeFileSync(join(home, 'config.json'), JSON.stringify(config(t)))
    write(threads)
    const r = workerConfigReaders(
      home,
      home,
      () => ({ agentDir: join(home, 'agent'), args: [], workers: true }) as never,
      () => {},
      () => ({ CLAUDE_CONFIG_DIR: claudeDir }),
    )
    const sig = () => Object.fromEntries((r.threads() ?? []).map((t) => [t.id, t.plugins]))
    return { sig, write, claudeDir }
  }

  it('is Main’s user-scope set plus the thread’s own installed plugins, sorted; other threads get Main’s set only', () => {
    const x = readers({ 'a@m': true, 'b@m': false, 'c@m': false }, [
      dedicated('trip', { plugins: ['c@m', 'b@m'] }),
      dedicated('work'),
    ])
    expect(x.sig()).toEqual({ trip: ['a@m', 'b@m', 'c@m'], work: ['a@m'] })
  })

  it('a listed plugin that is not installed, and a channel plugin, are not in it', () => {
    const x = readers({ 'a@m': true, [TELEGRAM]: false }, [
      dedicated('trip', { plugins: ['ghost@m', TELEGRAM, 'a@m'] }),
    ])
    expect(x.sig()).toEqual({ trip: ['a@m'] })
  })

  it('a channel plugin by name from ANY marketplace is not in it', () => {
    const x = readers({ 'a@m': true, 'telegram@other': false, 'imessage@m': false }, [
      dedicated('trip', { plugins: ['telegram@other', 'imessage@m', 'a@m'] }),
    ])
    expect(x.sig()).toEqual({ trip: ['a@m'] })
  })

  it('changing one thread’s list changes that thread’s signature only', () => {
    const x = readers({ 'a@m': true, 'b@m': false }, [dedicated('trip'), dedicated('work')])
    const before = x.sig()
    x.write([dedicated('trip', { plugins: ['b@m'] }), dedicated('work')])
    const after = x.sig()
    expect(after.work).toEqual(before.work)
    expect(after.trip).not.toEqual(before.trip)
    expect(after.trip).toEqual(['a@m', 'b@m'])
  })

  it('a thread session that was launched without the list restarts, once, after its turn, naming plugins; the others stay', () => {
    const x = readers({ 'a@m': true, 'b@m': false }, [dedicated('trip'), dedicated('work')])
    const at = (id: string): WorkerThread => {
      const t = dedicatedThreads(config([dedicated('trip'), dedicated('work')]), '/home/alex/agent')?.find(
        (y) => y.id === id,
      ) as WorkerThread
      return { ...t, plugins: x.sig()[id] as string[] }
    }
    const launchedTrip = launchedRecord(at('trip'), '/home/alex/trip')
    const launchedWork = launchedRecord(at('work'), '/home/alex/work')
    x.write([dedicated('trip', { plugins: ['b@m'] }), dedicated('work')])
    const real = () => '/home/alex/trip'
    const trip = compareLaunch(launchedTrip, wantedLaunch(at('trip'), real))
    expect(trip).toMatchObject({ kind: 'restart', changed: ['plugins'] })
    const work = compareLaunch(
      launchedWork,
      wantedLaunch(at('work'), () => '/home/alex/work'),
    )
    expect(work).toEqual({ kind: 'none' })
  })
})

describe('the launch’s own settings', () => {
  function world(installed: Record<string, boolean> = { 'a@m': true, 'b@m': false }) {
    const root = tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    const trip = join(userHome, 'trip')
    const claudeDir = join(userHome, '.claude')
    for (const d of [agentDir, talosHome, trip, claudeDir]) mkdirSync(d, { recursive: true })
    writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
    claudeFiles(claudeDir, installed)
    const audits: Array<{ event: string; fields?: Record<string, string> }> = []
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
      audit: (event: string, fields?: Record<string, string>) => audits.push({ event, ...(fields ? { fields } : {}) }),
    })
    const plan = (thread: Partial<WorkerThread> = {}) =>
      planner({
        thread: { id: 'trip', cwd: trip, model: 'inherit', effort: null, parentCwd: null, ...thread },
        sessionId: '11111111-2222-3333-4444-555555555555',
        resume: false,
        nonce: 'ab'.repeat(16),
        baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
      })
    return { plan, audits, claudeDir }
  }
  const enabled = (p: ReturnType<ReturnType<typeof world>['plan']>) => {
    if ('refused' in p) throw new Error(p.refused.detail)
    return JSON.parse(p.settingsJSON).enabledPlugins as Record<string, boolean>
  }

  onCaseExactTmp(
    'the thread’s own installed plugins are switched on in its --settings, with the channel plugins still off',
    () => {
      const w = world()
      const set = enabled(w.plan({ threadPlugins: ['b@m'] }))
      expect(set['b@m']).toBe(true)
      expect(set[TELEGRAM]).toBe(false)
      expect(set['imessage@claude-plugins-official']).toBe(false)
      // a thread without a list gets no key of its own
      expect(enabled(w.plan())).not.toHaveProperty('b@m')
    },
  )

  onCaseExactTmp('a channel plugin by name from another marketplace is never switched on either', () => {
    const w = world({ 'a@m': true, 'telegram@other': false })
    const set = enabled(w.plan({ threadPlugins: ['telegram@other', 'a@m'] }))
    expect(set['telegram@other']).not.toBe(true)
    expect(set['a@m']).toBe(true)
  })

  onCaseExactTmp('a channel plugin in the list stays off', () => {
    const w = world({ 'a@m': true, [TELEGRAM]: false })
    const set = enabled(w.plan({ threadPlugins: [TELEGRAM, 'a@m'] }))
    expect(set[TELEGRAM]).toBe(false)
    expect(set['a@m']).toBe(true)
  })

  onCaseExactTmp('a listed plugin that is not installed is skipped, with one audit line naming it', () => {
    const w = world()
    const set = enabled(w.plan({ threadPlugins: ['ghost@m', 'b@m'] }))
    expect(set).not.toHaveProperty('ghost@m')
    expect(set['b@m']).toBe(true)
    const lines = w.audits.filter((a) => a.event === 'worker_plugin_not_installed')
    expect(lines).toHaveLength(1)
    expect(lines[0]?.fields).toMatchObject({ thread: 'trip', plugin: 'ghost@m' })
  })

  onCaseExactTmp('the spec hash moves with the list, so the thread’s next start is its own launch', () => {
    const w = world()
    const hash = (threadPlugins?: string[]) => {
      const p = w.plan(threadPlugins ? { threadPlugins } : {})
      if ('refused' in p) throw new Error(p.refused.detail)
      return p.specHash
    }
    expect(hash(['b@m'])).not.toBe(hash())
    expect(hash(['b@m'])).toBe(hash(['b@m']))
  })

  onCaseExactTmp('a thread with an MCP list: its own plugin is not switched off by the list', () => {
    const w = world()
    const set = enabled(w.plan({ mcpAllow: [], threadPlugins: ['b@m'] }))
    expect(set['b@m']).toBe(true)
    // the ones it did not ask for are off, as before
    expect(set['a@m']).not.toBe(true)
  })
})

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

  onCaseExactTmp('the list names its server: the plugin is on, and the list holds that server', () => {
    const plan = world()
    const p = plan({ mcpAllow: ['plugin:srv:s1'], threadPlugins: ['srv@m'] })
    expect(settingsOf(p).enabledPlugins['srv@m']).toBe(true)
    if ('refused' in p) throw new Error(p.refused.detail)
    expect(p.mcpLeftOut?.missing ?? []).toEqual([])
  })

  onCaseExactTmp(
    'the list does not name its server: the plugin stays off for this thread, as the list says (a list is about servers)',
    () => {
      const plan = world()
      expect(settingsOf(plan({ mcpAllow: [], threadPlugins: ['srv@m'] })).enabledPlugins['srv@m']).toBe(false)
    },
  )

  onCaseExactTmp('with no MCP list the plugin is simply on', () => {
    const plan = world()
    expect(settingsOf(plan({ threadPlugins: ['srv@m'] })).enabledPlugins['srv@m']).toBe(true)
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
      baseEnv: { PATH: '/usr/bin', HOME: '/home/alex' },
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

  onCaseExactTmp(
    'the build writes the thread’s plugins on and never a channel plugin, even when asked; the check passes it',
    () => {
      const i = inputs({ settingSources: 'user', systemPromptFile: true, threadPlugins: ['b@m', TELEGRAM] })
      const s = buildWorkerSpec(i)
      const set = JSON.parse(s.settingsJSON).enabledPlugins
      expect(set['b@m']).toBe(true)
      expect(set[TELEGRAM]).toBe(false)
      expect(() => validateSpec(s, trustedOf(i, s.cwd))).not.toThrow()
    },
  )

  onCaseExactTmp(
    'a settings file changed to switch a channel plugin on, or to name something that is not a plugin key, is refused',
    () => {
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
    },
  )
})
