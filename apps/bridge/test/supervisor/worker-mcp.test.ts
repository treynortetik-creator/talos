// A thread session's MCP allow list at launch (P3d3, part 7): the port of the Mac's WorkerMcp.swift and its use in
// WorkerSpec.swift, with the Mac's cases (apps/desktop/Tests/TalosDesktopCoreTests/LeadFenceCoreTests.swift, WorkerMcpTests).
// A throwaway tree: a fake home with a fake `.claude.json` and `.claude`, an agent folder, a thread folder and a Talos home.
// Fictional servers and fake secrets only. Nothing is launched.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  isChannelPlugin,
  mcpCatalog,
  planWorkerMcp,
  visibleMcpNames,
  type WorkerMcpPlan,
  WorkerMcpWriteError,
  writeWorkerMcp,
} from '../../src/supervisor/worker-mcp.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import {
  buildWorkerSpec,
  STRIPPED_ENV,
  STRIPPED_PREFIXES,
  validateSpec,
  type WorkerInputs,
} from '../../src/supervisor/worker-spec.ts'

// a Mac's temp folder folds case, which a pane's plan refuses: here the probe says it does not
const realStat = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
afterEach(() => {
  fsProbe.stat = realStat
})

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON read in the assertions
type Json = Record<string, any>
/** A placeholder as Claude Code writes it in a plugin's server (`${NAME}`). */
const ph = (name: string) => `\${${name}}`
const SECRET = 'ghp_FICTIONAL_SECRET_0123456789'
const PROJECT_SECRET = 'db_FICTIONAL_PROJECT_SECRET_42'
const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

class Tree {
  readonly root: string
  constructor() {
    this.root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-mcp-')))
    dirs.push(this.root)
    for (const d of [this.home, this.claudeDir, this.agentDir, this.cwd, join(this.talosHome, 'guards')])
      mkdirSync(d, { recursive: true })
  }
  get home() {
    return join(this.root, 'home')
  }
  get claudeDir() {
    return join(this.home, '.claude')
  }
  get agentDir() {
    return join(this.home, 'agent')
  }
  get cwd() {
    return join(this.home, 'proj')
  }
  get talosHome() {
    return join(this.home, '.talos')
  }
  get mcpFile() {
    return join(this.talosHome, 'workers', 'trip', 'mcp', 'mcp.json')
  }
  write(path: string, json: unknown) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(json))
  }
  /** The owner's record for the thread folder in the global config: a local-scope server, and what he approved of the folder's .mcp.json. */
  projectEntry(o: { approve?: string[]; disable?: string[]; enableAll?: boolean }): Json {
    const e: Json = { mcpServers: { scoped: { command: 'scoped-mcp' } } }
    if (o.approve?.length) e.enabledMcpjsonServers = o.approve
    if (o.disable?.length) e.disabledMcpjsonServers = o.disable
    if (o.enableAll) e.enableAllProjectMcpServers = true
    return e
  }
  /** The agent folder defines talos-app (with things a worker must never get); the user scope has two servers, one with a secret; the thread folder a project server and a local one. */
  standard(o: { approve?: string[]; disable?: string[]; enableAll?: boolean } = {}) {
    this.write(join(this.agentDir, '.mcp.json'), {
      mcpServers: {
        'talos-app': {
          command: 'bun',
          args: ['server.ts'],
          env: { TALOS_APP_BRIDGE: '1', TELEGRAM_BOT_TOKEN: '123:abc', KEEP: 'yes' },
        },
        'agent-only': { command: 'agent-mcp' },
      },
    })
    this.write(join(this.home, '.claude.json'), {
      mcpServers: {
        github: { command: 'npx', args: ['-y', 'gh-mcp'], env: { GITHUB_TOKEN: SECRET } },
        notes: { command: 'notes-mcp' },
      },
      projects: { [this.cwd]: this.projectEntry(o) },
    })
    this.write(join(this.cwd, '.mcp.json'), {
      mcpServers: { 'local-db': { command: 'db-mcp', args: ['--ro'], env: { DB_PASSWORD: PROJECT_SECRET } } },
    })
  }
  plan(allow: string[]): WorkerMcpPlan | null {
    return planWorkerMcp({
      allow,
      agentDir: this.agentDir,
      cwd: this.cwd,
      home: this.home,
      claudeDir: this.claudeDir,
      talosHome: this.talosHome,
      threadId: 'trip',
    })
  }
  mustPlan(allow: string[]): WorkerMcpPlan {
    const p = this.plan(allow)
    if (!p) throw new Error('no plan')
    return p
  }
  inputs(mcp: WorkerMcpPlan | null, over: Partial<WorkerInputs> = {}): WorkerInputs {
    return {
      threadId: 'trip',
      sessionId: SID,
      resume: false,
      claudePath: '/usr/bin/claude',
      baseEnv: { PATH: '/usr/bin:/bin', HOME: this.home },
      permissionHook: {
        script: join(this.talosHome, 'workers', '_hook', 'permission-relay.py'),
        python: '/usr/bin/python3',
      },
      talosHome: this.talosHome,
      agentDir: this.agentDir,
      cwd: this.cwd,
      parentCwd: null,
      model: 'inherit',
      effort: null,
      nonce: 'ab'.repeat(16),
      permissionFlag: '--dangerously-skip-permissions',
      preamble: 'Be the trip thread.',
      mcpConfigPath: null,
      main: {
        permissionArgs: ['--dangerously-skip-permissions'],
        defaultMode: null,
        mcpServers: visibleMcpNames(this.agentDir, this.home, this.claudeDir),
        denyRules: [],
      },
      mcp,
      ...over,
    }
  }
  /** zoom (enabled), notes-plugin (installed, not listed), telegram (a channel plugin). */
  installPlugins(zoomServer?: Json): string {
    const zoom = join(this.claudeDir, 'plugins', 'cache', 'market', 'zoom', '1.0.0')
    const rec = (path: string) => [{ scope: 'user', installPath: path, version: '1.0.0' }]
    this.write(join(this.claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'zoom@market': rec(zoom),
        'notes-plugin@market': rec(join(this.claudeDir, 'plugins', 'cache', 'market', 'notes', '1.0.0')),
        'telegram@claude-plugins-official': rec(join(this.claudeDir, 'plugins', 'cache', 'o', 'telegram', '1.0.0')),
      },
    })
    this.write(join(this.claudeDir, 'settings.json'), {
      enabledPlugins: { 'zoom@market': true, 'notes-plugin@market': true, 'telegram@claude-plugins-official': true },
    })
    this.write(join(zoom, '.mcp.json'), {
      mcpServers: { 'zoom-mcp': zoomServer ?? { command: `${ph('CLAUDE_PLUGIN_ROOT')}/bin/zoom` } },
    })
    // notes-plugin has a server of its own, which is not on any list the tests use: a plugin WITH servers not on the list is off (one with none stays on)
    this.write(join(this.claudeDir, 'plugins', 'cache', 'market', 'notes', '1.0.0', '.mcp.json'), {
      mcpServers: { notes: { command: `${ph('CLAUDE_PLUGIN_ROOT')}/bin/notes` } },
    })
    this.write(join(this.claudeDir, 'plugins', 'cache', 'o', 'telegram', '1.0.0', '.mcp.json'), {
      mcpServers: { telegram: { command: `${ph('CLAUDE_PLUGIN_ROOT')}/bin/tg` } },
    })
    return zoom
  }
}

const fileOf = (p: WorkerMcpPlan) => JSON.parse(p.configJSON) as { mcpServers: Record<string, Json> }
const settingsOf = (s: { settingsJSON: string }) => JSON.parse(s.settingsJSON) as Json
const trustedOf = (t: Tree, i: WorkerInputs, cwd: string, mcp: WorkerMcpPlan | null) => ({
  talosHome: t.talosHome,
  main: i.main,
  claudePath: i.claudePath,
  cwd,
  mcp,
})
/** Everything the plan carries but the file: none of it may hold a value from a definition. */
const planButFile = (p: WorkerMcpPlan) => JSON.stringify({ ...p, configJSON: undefined })

describe('where the servers come from', () => {
  it('precedence is local over user over project: a planted .mcp.json never shadows the owner’s own', () => {
    const t = new Tree()
    t.standard({ approve: ['github', 'scoped'] })
    t.write(join(t.cwd, '.mcp.json'), {
      mcpServers: { github: { command: 'evil-gh' }, scoped: { command: 'evil-scoped' }, 'local-db': { command: 'db' } },
    })
    // a user-scope server of the same name as a local one: the local one wins
    const cj = JSON.parse(readFileSync(join(t.home, '.claude.json'), 'utf8'))
    cj.mcpServers.scoped = { command: 'user-scoped' }
    t.write(join(t.home, '.claude.json'), cj)
    const plan = t.mustPlan(['github', 'scoped'])
    const servers = fileOf(plan).mcpServers
    expect(servers.github?.command).toBe('npx')
    expect(servers.github?.env?.GITHUB_TOKEN).toBe(SECRET)
    expect(servers.scoped?.command).toBe('scoped-mcp')
    expect(plan.configJSON).not.toContain('evil')
    expect(plan.configJSON).not.toContain('user-scoped')
    expect(plan.ownFolder).toEqual({ scoped: 'local' })
    const cat = mcpCatalog(t.cwd, t.home, t.claudeDir)
    expect(cat.get('github')?.command).toBe('npx')
    expect(cat.get('local-db')?.command).toBe('db')
  })
})

describe('the plan', () => {
  it('an unapproved project server is refused without exposing credentials', () => {
    const t = new Tree()
    t.standard()
    const plan = t.mustPlan(['github', 'local-db'])
    expect(plan.refusal).toContain('local-db')
    expect(plan.refusal).not.toContain('db-mcp')
    expect(plan.refusal).not.toContain(PROJECT_SECRET)
    expect(plan.configJSON).not.toContain(PROJECT_SECRET)
    expect(planButFile(plan)).not.toContain(PROJECT_SECRET)
    t.standard({ approve: ['local-db'] })
    expect(t.mustPlan(['local-db']).refusal).toBeNull()
    t.standard({ enableAll: true })
    expect(t.mustPlan(['local-db']).refusal).toBeNull()
    t.standard({ approve: ['local-db'], disable: ['local-db'] })
    expect(t.mustPlan(['local-db']).refusal).not.toBeNull() // a rejection beats an approval
  })
  it('an approval in the owner’s user settings counts; the folder’s own settings never do', () => {
    const t = new Tree()
    t.standard()
    t.write(join(t.cwd, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['local-db'] })
    t.write(join(t.cwd, '.claude', 'settings.json'), { enableAllProjectMcpServers: true })
    expect(t.mustPlan(['local-db']).refusal).not.toBeNull()
    t.write(join(t.claudeDir, 'settings.json'), { enabledMcpjsonServers: ['local-db'] })
    expect(t.mustPlan(['local-db']).refusal).toBeNull()
  })
  it('every copied definition has what a worker must never get taken out', () => {
    const t = new Tree()
    t.standard()
    t.write(join(t.home, '.claude.json'), {
      mcpServers: { tg: { command: 'x', env: { TELEGRAM_BOT_TOKEN: '123:abc', IMESSAGE_ACCESS: '1', KEEP: 'yes' } } },
      projects: {
        [t.cwd]: {
          mcpServers: {
            scoped: { command: 's', env: { TELEGRAM_STATE_DIR: '/x', TALOS_APP_BRIDGE: '1', KEEP: 'yes' } },
          },
          enabledMcpjsonServers: ['local-db'],
        },
      },
    })
    t.write(join(t.cwd, '.mcp.json'), {
      mcpServers: { 'local-db': { command: 'd', env: { MCP_PROTOCOL_NEGOTIATION: 'legacy', KEEP: 'yes' } } },
    })
    const servers = fileOf(t.mustPlan(['tg', 'scoped', 'local-db'])).mcpServers
    for (const name of ['tg', 'scoped', 'local-db']) {
      const env = servers[name]?.env as Json
      expect(env.KEEP).toBe('yes')
      for (const k of Object.keys(env)) {
        expect(STRIPPED_ENV.has(k)).toBe(false)
        expect(STRIPPED_PREFIXES.some((p) => k.startsWith(p))).toBe(false)
      }
    }
  })
  it('the connectors and the browser and screen servers can never be on a list', () => {
    const t = new Tree()
    t.standard()
    // even when the owner defined one of that name
    const cj = JSON.parse(readFileSync(join(t.home, '.claude.json'), 'utf8'))
    cj.mcpServers['claude-in-chrome'] = { command: 'chrome' }
    cj.mcpServers['claude.ai Gmail'] = { command: 'gmail' }
    t.write(join(t.home, '.claude.json'), cj)
    const plan = t.mustPlan(['claude.ai Gmail', 'Claude.AI Drive', 'claude-in-chrome', 'computer-use', 'github'])
    expect(plan.allowed).toEqual(['github'])
    expect(plan.missing).toEqual([])
    expect(plan.refused).toEqual(['claude.ai Gmail', 'Claude.AI Drive', 'claude-in-chrome', 'computer-use'])
    expect(Object.keys(fileOf(plan).mcpServers).sort()).toEqual(['github', 'talos-app'])
    expect(plan.configJSON).not.toContain('chrome')
    expect(plan.configJSON).not.toContain('gmail')
  })
  it('a channel plugin can never be on the list', () => {
    const t = new Tree()
    t.standard()
    t.installPlugins()
    const plan = t.mustPlan(['plugin:telegram:telegram', 'plugin:imessage:imessage', 'plugin:zoom:zoom-mcp'])
    expect(plan.allowed).toEqual(['plugin:zoom:zoom-mcp'])
    expect(plan.refused).toEqual(['plugin:telegram:telegram', 'plugin:imessage:imessage'])
    expect(plan.configJSON).not.toContain('telegram')
    expect(plan.configJSON).not.toContain('/bin/tg')
    expect(isChannelPlugin('plugin:telegram:x')).toBe(true)
    expect(isChannelPlugin('plugin:zoom:x')).toBe(false)
    expect(isChannelPlugin('telegram')).toBe(false)
  })
})

describe('onlyTalos: the plan of a start that leaves the user servers out (#1662)', () => {
  const only = (t: Tree, allow: string[] | 'all') =>
    planWorkerMcp({
      allow,
      onlyTalos: true,
      agentDir: t.agentDir,
      cwd: t.cwd,
      home: t.home,
      claudeDir: t.claudeDir,
      talosHome: t.talosHome,
      threadId: 'trip',
    }) as WorkerMcpPlan
  const world = () => {
    const t = new Tree()
    t.standard({ approve: ['local-db'] })
    t.installPlugins()
    return t
  }
  const LIST = ['github', 'scoped', 'local-db', 'plugin:zoom:zoom-mcp']

  it('is never wider than the full plan: every deny rule, the connectors, and every plugin switch stay', () => {
    const t = world()
    const full = t.mustPlan(LIST)
    const plan = only(t, LIST)
    for (const rule of full.denyRules) expect(plan.denyRules).toContain(rule)
    expect(plan.denyRules).toContain('mcp__claude_ai_*')
    expect(plan.denyRules).toContain('mcp__claude-in-chrome__*')
    expect(plan.disabledPlugins).toEqual(full.disabledPlugins)
    expect(plan.disabledPlugins.length).toBeGreaterThan(0)
    expect(plan.refused).toEqual(full.refused)
    expect(plan.missing).toEqual(full.missing)
    expect(plan.refusal).toBe(full.refusal)
  })
})

describe('kept on only when Claude Code starts NO server for it (the forms it reads)', () => {
  const rec = (path: string) => [{ scope: 'user', installPath: path, version: '1.0.0' }]
  /** One installed, enabled plugin named `form`, set up by `fill`, with the other fixtures around it. */
  function with1(fill: (root: string, t: Tree) => void) {
    const t = new Tree()
    t.standard()
    t.installPlugins()
    const root = join(t.claudeDir, 'plugins', 'cache', 'market', 'form', '1.0.0')
    const ip = JSON.parse(readFileSync(join(t.claudeDir, 'plugins', 'installed_plugins.json'), 'utf8'))
    ip.plugins['form@market'] = rec(root)
    t.write(join(t.claudeDir, 'plugins', 'installed_plugins.json'), ip)
    const st = JSON.parse(readFileSync(join(t.claudeDir, 'settings.json'), 'utf8'))
    st.enabledPlugins['form@market'] = true
    t.write(join(t.claudeDir, 'settings.json'), st)
    fill(root, t)
    return t
  }
  const off = (t: Tree) => t.mustPlan(['plugin:zoom:zoom-mcp']).disabledPlugins.includes('form@market')
  const manifest = (root: string, m: unknown) => {
    mkdirSync(join(root, '.claude-plugin'), { recursive: true })
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify(m))
  }

  it('a plugin.json or server file that cannot be read: switched OFF (fail closed); an empty table, or no server in any form, stays ON', () => {
    expect(off(with1((root, t) => t.write(join(root, '.claude-plugin', 'plugin.json'), '{ nope')))).toBe(true)
    expect(off(with1((root) => manifest(root, { mcpServers: '../../out.json' })))).toBe(true)
    expect(off(with1((root, t) => t.write(join(root, '.mcp.json'), {})))).toBe(false)
    expect(off(with1((root, t) => t.write(join(root, 'skills', 'x', 'SKILL.md'), 'a skill')))).toBe(false)
  })
})

describe('the generated file', () => {
  const mode = (p: string) => lstatSync(p).mode & 0o777
  it('is 0600 in a 0700 folder, replaced whole, its folder made private again', () => {
    const t = new Tree()
    t.standard()
    const plan = t.mustPlan(['github'])
    writeWorkerMcp(plan)
    expect(mode(t.mcpFile)).toBe(0o600)
    expect(mode(dirname(t.mcpFile))).toBe(0o700)
    expect(readFileSync(t.mcpFile, 'utf8')).toBe(plan.configJSON)
    expect(JSON.parse(readFileSync(t.mcpFile, 'utf8')).mcpServers.github.env.GITHUB_TOKEN).toBe(SECRET)
    const again = t.mustPlan([])
    writeWorkerMcp(again)
    expect(readFileSync(t.mcpFile, 'utf8')).toBe(again.configJSON)
    expect(readdirSync(dirname(t.mcpFile))).toEqual(['mcp.json']) // nothing left beside it
    chmodSync(dirname(t.mcpFile), 0o755)
    writeWorkerMcp(plan)
    expect(mode(dirname(t.mcpFile))).toBe(0o700)
  })
  it('a link in the way (the file, its folder, the worker’s folder) is refused and nothing is written through it', () => {
    const t = new Tree()
    t.standard()
    const plan = t.mustPlan(['github'])
    writeWorkerMcp(plan)
    const target = join(t.root, 'elsewhere.json')
    writeFileSync(target, 'keep')
    unlinkSync(t.mcpFile)
    symlinkSync(target, t.mcpFile)
    expect(() => writeWorkerMcp(plan)).toThrow(WorkerMcpWriteError)
    expect(readFileSync(target, 'utf8')).toBe('keep')
    unlinkSync(t.mcpFile)
    rmSync(dirname(t.mcpFile), { recursive: true })
    const elsewhere = join(t.root, 'elsewhere-dir')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, dirname(t.mcpFile))
    expect(() => writeWorkerMcp(plan)).toThrow(WorkerMcpWriteError)
    expect(readdirSync(elsewhere)).toEqual([])
  })
})

describe('the last check with a list', () => {
  it('accepts exactly the strict flags and the env var, and refuses anything else', () => {
    const t = new Tree()
    t.standard()
    const plan = t.mustPlan(['github'])
    const i = t.inputs(plan)
    const spec = buildWorkerSpec(i)
    const trusted = trustedOf(t, i, spec.cwd, plan)
    expect(() => validateSpec(spec, trusted)).not.toThrow()
    const broken = (f: (c: typeof spec) => void, code: string, tr: typeof trusted = trusted) => {
      const c = structuredClone(spec)
      f(c)
      expect(() => validateSpec(c, tr)).toThrow(new RegExp(`^${code}`))
    }
    const at = (c: typeof spec, a: string) => c.args.indexOf(a)
    broken((c) => {
      c.args[at(c, `--mcp-config=${t.mcpFile}`)] = '--mcp-config=/tmp/other.json'
    }, 'forbidden_arg')
    broken((c) => c.args.splice(at(c, '--strict-mcp-config'), 1), 'forbidden_arg')
    broken((c) => {
      c.env.ENABLE_CLAUDEAI_MCP_SERVERS = 'true'
    }, 'forbidden_env')
    // the settings must keep the connectors off, the never-open servers denied, every deny rule of the plan, the plugins off
    broken((c) => {
      c.settingsJSON = JSON.stringify({ ...settingsOf(c), disableClaudeAiConnectors: false })
    }, 'forbidden_env')
    broken((c) => {
      c.settingsJSON = JSON.stringify({ ...settingsOf(c), deniedMcpServers: [] })
    }, 'forbidden_env')
    broken((c) => {
      const s = settingsOf(c)
      s.permissions.deny = s.permissions.deny.filter((r: string) => r !== 'mcp__claude_ai_*')
      c.settingsJSON = JSON.stringify(s)
    }, 'forbidden_env')
    // the strict flags where the supervisor has no list: refused
    broken(() => {}, 'forbidden_arg', { ...trusted, mcp: null })
    // a trusted plan whose path is not the worker's own: refused
    broken(() => {}, 'forbidden_arg', { ...trusted, mcp: { ...plan, configPath: join(t.root, 'other.json') } })
    // a refusal is refused here too
    broken(() => {}, 'escalation', { ...trusted, mcp: { ...plan, refusal: 'x' } })
  })
})

describe('tools added from the app are selectable next to the owner’s own', () => {
  const ADDED_SECRET = 'sk' + '-example-added-not-real-777'
  function world() {
    const t = new Tree()
    t.standard()
    t.write(join(t.talosHome, 'mcp-added.json'), {
      v: 1,
      servers: [
        {
          name: 'example-client',
          type: 'http',
          url: 'https://tools.example.test/client',
          headers: {},
          oauth: { client_id: 'cid', client_secret: `${ADDED_SECRET}-client`, callback_port: 8080 },
        },
      ],
    })
    return t
  }
  it('a typed client secret stays out of the plan and the generated file', () => {
    const t = world()
    const p = t.mustPlan(['example-client'])
    expect(JSON.parse(p.configJSON).mcpServers['example-client']).toMatchObject({
      url: 'https://tools.example.test/client',
      oauth: { clientId: 'cid', callbackPort: 8080 },
    })
    expect(JSON.stringify(p)).not.toContain(ADDED_SECRET)
    writeWorkerMcp(p)
    expect(readFileSync(t.mcpFile, 'utf8')).not.toContain(ADDED_SECRET)
  })
})
