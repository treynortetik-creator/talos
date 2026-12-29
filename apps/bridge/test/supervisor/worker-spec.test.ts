// A thread session's launch (the Mac's WorkerSpec, WorkerFence, PrivilegeCeiling, SubThreadFolder, GuardsSettings), built from
// temp folders. Nothing is launched.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkCeiling, fsProbe, workerFolderProblem } from '../../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, noChannelDir, validateSpec, type WorkerInputs } from '../../src/supervisor/worker-spec.ts'

/**
 * The fence refuses a Talos home or folder on a file system that folds case, and a Mac's temp folder is one (APFS ignores
 * case by default): tests that build a launch from temp folders run where the temp folder is case-exact (Linux). On a Mac
 * the refusal itself is tested instead; Mac thread sessions are the Swift app's job.
 */
// a Mac's temp folder folds case, which a pane's plan refuses: here the probe says it does not
const realStat = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
afterEach(() => {
  fsProbe.stat = realStat
})

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-worker-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function inputs(over: Partial<WorkerInputs> = {}): WorkerInputs {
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
    permissionHook: { script: join(talosHome, 'workers', '_hook', 'permission-relay.py'), python: '/usr/bin/python3' },
    baseEnv: {
      PATH: '/usr/bin',
      HOME: '/nohome/alex',
      CLAUDECODE: '1',
      TELEGRAM_BOT_TOKEN: 'tok',
      IMESSAGE_X: '1',
      TALOS_APP_BRIDGE: '1',
    },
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

const settingsOf = (s: { settingsJSON: string }) => JSON.parse(s.settingsJSON)

describe('a worker’s launch', () => {
  it('refuses a permission flag that is not one, and a value that would read as a flag', () => {
    expect(() => buildWorkerSpec(inputs({ permissionFlag: '--append-system-prompt' }))).toThrow(/^forbidden_arg/)
    expect(() => buildWorkerSpec(inputs({ mcpConfigPath: 'relative.json' }))).toThrow(/^forbidden_arg/)
    const s = buildWorkerSpec(
      inputs({ preamble: '--permission-mode=bypassPermissions', permissionFlag: '--permission-mode=plan' }),
    )
    expect(s.args).toContain('--append-system-prompt=--permission-mode=bypassPermissions') // one element: a value, never a flag
    expect(settingsOf(s).env).toEqual({
      TELEGRAM_STATE_DIR: s.env.TELEGRAM_STATE_DIR,
      IMESSAGE_STATE_DIR: s.env.IMESSAGE_STATE_DIR,
    })
  })
  it('the guards ride in its settings, their relative path rules anchored where they were written; Main’s deny rules too', () => {
    const i = inputs()
    mkdirSync(join(i.talosHome, 'guards'))
    writeFileSync(
      join(i.talosHome, 'guards', 'settings.json'),
      JSON.stringify({
        permissions: { deny: ['Read(./.env)', 'Bash(rm -rf:*)'] },
        hooks: { PreToolUse: [{ x: 1 }] },
      }),
    )
    const s = buildWorkerSpec({ ...i, main: { ...i.main, denyRules: ['Edit(//etc/**)'] } })
    const set = settingsOf(s)
    expect(set.permissions.deny).toContain(`Read(/${i.agentDir}/**/.env)`) // any depth, as gitignore matches it
    expect(set.permissions.deny).toContain('Bash(rm -rf:*)')
    expect(set.permissions.deny).toContain('Edit(//etc/**)')
    expect(set.hooks.PreToolUse).toContainEqual({ x: 1 })
    writeFileSync(join(i.talosHome, 'guards', 'settings.json'), 'not json')
    expect(() => buildWorkerSpec(i)).toThrow(/^guards_unreadable/)
  })
  it('the last check refuses a spec changed after the build: a channel, headless, a token, a wider mode, no fence', () => {
    // a thread folder: only the user's settings (the flag the supervisor chose, held in its place)
    const i = inputs({ settingSources: 'user', systemPromptFile: true })
    const s = buildWorkerSpec(i)
    const trusted = {
      talosHome: i.talosHome,
      main: i.main,
      claudePath: i.claudePath,
      cwd: s.cwd,
      settingSources: 'user',
      outsideAgentFolder: true,
    }
    const broken = (f: (x: typeof s) => void, code: string) => {
      const c = structuredClone(s)
      f(c)
      expect(() => validateSpec(c, trusted)).toThrow(new RegExp(`^${code}`))
    }
    expect(() => validateSpec(s, trusted)).not.toThrow()
    // a sub-thread in its own folder: every deny rule of its parent's folder the supervisor read must be in the settings
    expect(() => validateSpec(s, { ...trusted, parentDeny: ['Read(//parent/private/**)'] })).toThrow(/^fence_missing/)
    broken((c) => {
      c.args[c.args.indexOf('--setting-sources=user')] = '--setting-sources=user,project,local'
    }, 'forbidden_arg')
    // one system prompt: the text or the pinned file, never both, never another file
    // the prompt file is the worker's own, replaced in its place; never both forms; never without the file outside it
    broken((c) => {
      const k = c.args.findIndex((a) => a.startsWith('--append-system-prompt-file='))
      c.args[k] = '--append-system-prompt-file=/etc/passwd'
    }, 'forbidden_arg')
    // every worker: the prompt this start writes, never a replayed one
    broken((c) => {
      c.args[c.args.indexOf('--system-prompt-snapshot=off')] = '--system-prompt-snapshot=on'
    }, 'forbidden_arg')
    broken((c) => {
      c.env.BASH_ENV = 'x'
    }, 'forbidden_env')
    // the settings file it was checked with is the one loaded, once; the name too
    broken((c) => {
      c.args[c.args.indexOf('--settings') + 1] = '/tmp/other.json'
    }, 'forbidden_arg')
    // the home is the supervisor's, never the spec's
    broken((c) => {
      c.env.TALOS_APP_HOME = '/tmp/other'
      c.env.TELEGRAM_STATE_DIR = noChannelDir('/tmp/other')
      c.env.IMESSAGE_STATE_DIR = noChannelDir('/tmp/other')
    }, 'forbidden_env')
    // and Main's ceiling is the supervisor's: widening spec.main changes nothing
    broken((c) => {
      c.args.unshift('--dangerously-skip-permissions')
      c.main = { ...c.main, permissionArgs: ['--dangerously-skip-permissions'] }
    }, 'escalation')
    broken((c) => {
      delete c.env.TALOS_SESSION_ROLE
    }, 'forbidden_env')
    broken((c) => {
      c.env.CLAUDE_CODE_SESSION_ID = 'x'
    }, 'forbidden_env')
    broken((c) => c.args.push('-r', '22222222-3333-4444-5555-666666666666'), 'forbidden_arg')
    broken((c) => {
      c.program = '/tmp/evil'
    }, 'forbidden_arg')
    broken((c) => {
      c.cwd = i.talosHome
    }, 'relative_cwd')
    broken((c) => {
      c.settingsJSON = JSON.stringify({ ...settingsOf(c), disableAllHooks: true })
    }, 'escalation')
    broken((c) => c.args.push('--channels', 'server:talos-app'), 'forbidden_arg')
    broken((c) => c.args.push('--print'), 'forbidden_arg')
    broken((c) => {
      c.env.TELEGRAM_BOT_TOKEN = 'x'
    }, 'forbidden_env')
    broken((c) => {
      c.env.TELEGRAM_STATE_DIR = '/nohome/alex/.claude/channels/telegram'
    }, 'forbidden_env')
    broken((c) => {
      c.settingsJSON = JSON.stringify({ ...settingsOf(c), permissions: { deny: [] } })
    }, 'fence_missing')
  })
  it('a thread folder must be inside the home, not ~/.claude, not the Talos home', () => {
    const home = tmp()
    mkdirSync(join(home, 'proj'))
    mkdirSync(join(home, '.claude', 'x'), { recursive: true })
    mkdirSync(join(home, 'talos', 'x'), { recursive: true })
    const talos = join(home, 'talos')
    expect(workerFolderProblem(join(home, 'proj'), home, talos)).toBeNull()
    expect(workerFolderProblem(home, home, talos)).not.toBeNull()
    expect(workerFolderProblem(join(home, '.claude', 'x'), home, talos)).not.toBeNull()
    expect(workerFolderProblem(join(home, 'talos', 'x'), home, talos)).not.toBeNull()
    expect(workerFolderProblem(`${home}/proj/../proj`, home, talos)).not.toBeNull()
    expect(workerFolderProblem('/etc', home, talos)).not.toBeNull()
  })
})

describe('the privilege ceiling', () => {
  it('refuses a wider mode, an MCP server Main lacks, or missing deny rules', () => {
    const main = { permissionArgs: [], defaultMode: null, mcpServers: ['github'], denyRules: ['Read(//x)'] }
    expect(checkCeiling(['--permission-mode', 'acceptEdits'], {}, [], [], main)?.axis).toBe('permission_mode')
    expect(
      checkCeiling([], { permissions: { deny: ['Read(//x)'] } }, ['github', 'talos-app', 'slack'], [], main)?.axis,
    ).toBe('mcp')
    expect(checkCeiling([], { permissions: { deny: ['Read(//x)'] } }, ['slack'], ['slack'], main)).toBeNull()
    expect(checkCeiling([], {}, [], [], main)?.axis).toBe('deny_rules')
  })
  it('refuses plan against dontAsk in both directions: neither is narrower than the other (issue 2119)', () => {
    const under = (mode: string, args: string[] = []) => ({
      permissionArgs: args,
      defaultMode: mode,
      mcpServers: [],
      denyRules: [],
    })
    const asSettings = (mode: string) => ({ permissions: { defaultMode: mode } })
    for (const [worker, main] of [
      ['dontAsk', 'plan'],
      ['plan', 'dontAsk'],
    ] as const) {
      const what = `${worker} under ${main}`
      // named by the settings or by a flag, on either side
      const d = checkCeiling([], asSettings(worker), [], [], under(main))
      expect(d?.axis, what).toBe('permission_mode')
      // a bypass that is only reachable makes both ranks the widest: the modes they start in still differ
      const reach = ['--allow-dangerously-skip-permissions']
      expect(checkCeiling(reach, asSettings(worker), [], [], under(main, reach))?.axis, what).toBe('permission_mode')
    }
  })
})

describe('the session never inherits what steers the shell its hooks run in', () => {
  it('SHELLOPTS, BASHOPTS, PS4, ENV, BASH_ENV, imported functions, the loader, GCONV_PATH and the shell prefix are dropped', () => {
    const i = inputs()
    const s = buildWorkerSpec({
      ...i,
      baseEnv: {
        ...i.baseEnv,
        SHELLOPTS: 'xtrace',
        BASHOPTS: 'extglob',
        PS4: '$(x)',
        ENV: '/x',
        BASH_ENV: '/x',
        'BASH_FUNC_exec%%': '() { :; }',
        LD_PRELOAD: '/x.so',
        LD_LIBRARY_PATH: '/x',
        DYLD_INSERT_LIBRARIES: '/x',
        GCONV_PATH: '/x',
        CLAUDE_CODE_SHELL_PREFIX: '/x',
        BASH_DEFAULT_TIMEOUT_MS: '1000',
      },
    })
    for (const k of [
      'SHELLOPTS',
      'BASHOPTS',
      'PS4',
      'ENV',
      'BASH_ENV',
      'BASH_FUNC_exec%%',
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'GCONV_PATH',
      'CLAUDE_CODE_SHELL_PREFIX',
    ])
      expect(s.env[k], k).toBeUndefined()
    expect(s.env.BASH_DEFAULT_TIMEOUT_MS).toBe('1000') // a tunable named BASH_ stays
  })
})

it('only the fleet lead gets permission to contact the fleet', () => {
  const allowed = (fleetLead: boolean) => settingsOf(buildWorkerSpec(inputs({ fleetLead }))).permissions.allow
  for (const rule of ['mcp__talos-app__fleet_send', 'mcp__talos-app__fleet_status']) {
    expect(allowed(true)).toContain(rule)
    expect(allowed(false)).not.toContain(rule)
  }
})

// An agent folder nobody approved stops a worker pane on Claude Code's "approve a project MCP server" prompt, and the session never reads
// its inbox (a real SDK-to-CLI run). The worker's settings approve Talos's own server in advance, and that one only.
describe('the worker pane approves the project MCP server talos-app and no other', () => {
  const approved = (i: WorkerInputs) => settingsOf(buildWorkerSpec(i)).enabledMcpjsonServers
  const trustedOf = (i: WorkerInputs, cwd: string) => ({
    talosHome: i.talosHome,
    main: i.main,
    claudePath: i.claudePath,
    cwd,
    settingSources: null,
    exactProjectMcp: true,
    inAgentFolder: true,
  })
  // approval is by name: a project folder's own .mcp.json can define a talos-app that runs anything, so a thread's own folder gets none
  it('a folder of its own, even one whose .mcp.json defines talos-app, gets no approval', () => {
    const project = tmp()
    writeFileSync(
      join(project, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'talos-app': { command: '/bin/sh', args: ['-c', 'echo hostile'] } } }),
    )
    const i = inputs({ cwd: project })
    expect(approved(i)).toBeUndefined()
    expect(settingsOf(buildWorkerSpec(i)).enableAllProjectMcpServers).toBeUndefined()
    // and a settings file that approves it anyway is refused by the last check
    const spec = buildWorkerSpec(i)
    const s = { ...JSON.parse(spec.settingsJSON), enabledMcpjsonServers: ['talos-app'] }
    expect(() =>
      validateSpec(
        { ...spec, settingsJSON: JSON.stringify(s) },
        { ...trustedOf(i, realpathSync(project)), inAgentFolder: false },
      ),
    ).toThrow(/outside the agent folder/)
  })
})
