// The SDK options of a thread session are the CLI launch plan's, field by field (src/sdk-thread/options.ts). The plan here is the
// real one: buildWorkerSpec's argv, env, cwd and settings for a thread, so a flag the launch gains later shows up as a stray
// argument or an extraArgs entry, never as a silent difference.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_CONNECTOR_DENY, workerMcpConfigPath } from '@talos-app/protocol'
import { buildSdkThreadOptions, type LaunchPlan, SdkOptionsRefused } from '../../src/sdk-thread/options.ts'
import { foldsCase, fsProbe } from '../../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, type WorkerInputs } from '../../src/supervisor/worker-spec.ts'

// skip: the fence refuses a case-folding temp folder (a Mac); Mac thread sessions are the Swift app's job
const onCaseExactTmp = it.skipIf(foldsCase(realpathSync(tmpdir())))

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkopt-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SERVERS = {
  'talos-app': { command: '/usr/bin/talos-app', args: ['mcp'], env: { TALOS_APP_HOME: '/home/alex/.talos' } },
}

function world(overArg: Partial<WorkerInputs> | ((d: { talosHome: string }) => Partial<WorkerInputs>) = {}) {
  const root = tmp()
  const agentDir = join(root, 'agent')
  const talosHome = join(root, 'talos')
  mkdirSync(agentDir)
  mkdirSync(talosHome)
  const mcp = join(root, 'mcp.json')
  writeFileSync(mcp, JSON.stringify({ mcpServers: SERVERS }))
  const over = typeof overArg === 'function' ? overArg({ talosHome }) : overArg
  const i: WorkerInputs = {
    threadId: 'trip',
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    claudePath: '/usr/bin/claude',
    permissionHook: { script: join(talosHome, 'workers', '_hook', 'permission-relay.py'), python: '/usr/bin/python3' },
    baseEnv: { PATH: '/usr/bin', HOME: '/home/alex', CLAUDE_CONFIG_DIR: '/home/alex/.claude-work' },
    talosHome,
    agentDir,
    cwd: null,
    parentCwd: null,
    model: 'sonnet',
    effort: null,
    nonce: 'ab'.repeat(16),
    permissionFlag: null,
    preamble: null,
    mcpConfigPath: mcp,
    main: { permissionArgs: [], defaultMode: null, mcpServers: [], denyRules: [] },
    ...over,
  }
  const spec = buildWorkerSpec(i)
  const plan: LaunchPlan = {
    launch: { session: 't-trip', argv: [spec.program, ...spec.args], cwd: spec.cwd, env: spec.env },
    settingsJSON: spec.settingsJSON,
    cwd: spec.cwd,
  }
  return { i, spec, plan, mcp, root }
}

const audits: Array<[string, Record<string, string> | undefined]> = []
const deps = (extra: Record<string, unknown> = {}) => ({
  audit: (e: string, f?: Record<string, string>) => void audits.push([e, f]),
  realFile: (p: string) => `${p}#real`,
  ...extra,
})
afterEach(() => {
  audits.length = 0
})

// the two options T3's builder sets besides the plan's own. The fence's case probe is stubbed, as always-allow-settings.test.ts does, so
// these run on a Mac's case-folding temp folder too.
describe('buildSdkThreadOptions: tools preset and partial messages', () => {
  const realProbe = fsProbe.stat
  beforeEach(() => {
    fsProbe.stat = () => null
  })
  afterEach(() => {
    fsProbe.stat = realProbe
  })

  it('pins the tools to the full Claude Code preset and asks for partial messages', () => {
    const w = world()
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.tools).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(o.includePartialMessages).toBe(true)
    // the preset is a fresh object each time: a change to one session's options never reaches the next
    ;(o.tools as { preset: string }).preset = 'x'
    expect(buildSdkThreadOptions(w.plan, deps()).tools).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  it('no caller can widen the tools: a `tools` dep is not read', () => {
    const w = world()
    const o = buildSdkThreadOptions(w.plan, deps({ tools: ['Bash'] }))
    expect(o.tools).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  it("exactly one name reaches the child: the plan's --name, never a second one as `title`", () => {
    const w = world()
    const o = buildSdkThreadOptions(w.plan, deps({ title: 'Trip planning' }))
    expect(o.extraArgs?.name).toBe('talos-trip')
    expect('title' in o).toBe(false)
  })
})

describe('buildSdkThreadOptions: the CLI plan, field by field', () => {
  onCaseExactTmp('takes its folder, settings file, model, session, MCP servers and environment from the plan', () => {
    const w = world()
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.cwd).toBe(w.spec.cwd)
    expect(o.pathToClaudeCodeExecutable).toBe('/usr/bin/claude#real')
    expect(o.settings).toBe(`${w.i.talosHome}/workers/trip/settings.json`)
    expect(o.model).toBe('sonnet')
    expect(o.sessionId).toBe(w.i.sessionId)
    expect(o.resume).toBeUndefined()
    // the MCP list goes by the file's path, never as JSON in the child's arguments
    expect(o.mcpServers).toBeUndefined()
    // the plan's own file is the whole list: strict, so the folder's .mcp.json is never read (a headless child starts what a pane would ask about)
    expect(o.strictMcpConfig).toBe(true)
    // the same environment, the login folder and the thread's identity included (a worker's hello needs them)
    expect(o.env).toEqual(w.spec.env)
    expect(o.env?.CLAUDE_CONFIG_DIR).toBe('/home/alex/.claude-work')
    expect(o.env?.TALOS_APP_WORKER_THREAD).toBe('trip')
    expect(o.env?.TALOS_APP_WORKER_NONCE).toBe('ab'.repeat(16))
    expect(o.env?.TALOS_SESSION_ROLE).toBe('worker')
    // the rest of the launch rides along as the CLI had it
    expect(o.extraArgs).toEqual({ name: 'talos-trip', 'mcp-config': w.mcp })
    // the CLI's own prompt with the worker's text appended; the plan's snapshot-off flag is the SDK's `snapshot: false`
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', snapshot: false })
    expect(audits).toEqual([])
  })

  onCaseExactTmp(
    'allows exactly the worker’s two channel tools, in the default mode too (a headless child has nobody to ask)',
    () => {
      const w = world({ main: { permissionArgs: [], defaultMode: 'default', mcpServers: [], denyRules: [] } })
      const o = buildSdkThreadOptions(w.plan, deps())
      expect(o.permissionMode).toBe('default')
      const both = ['mcp__talos-app__read_inbound', 'mcp__talos-app__reply', 'mcp__talos-app__no_answer']
      expect(o.allowedTools).toEqual(both)
      // the settings file carries the same two rules (a rooted plan's cannot: that is why the option exists)
      const allow = (JSON.parse(w.plan.settingsJSON) as { permissions: { allow?: string[] } }).permissions.allow ?? []
      for (const t of both) expect(allow).toContain(t)
      expect(allow.filter((r) => r.startsWith('mcp__'))).toEqual(both)
    },
  )

  onCaseExactTmp('fleet_send and fleet_status are allowed for the fleet lead thread only', () => {
    const w = world()
    expect(buildSdkThreadOptions(w.plan, deps({ fleetLead: true })).allowedTools).toEqual([
      'mcp__talos-app__read_inbound',
      'mcp__talos-app__reply',
      'mcp__talos-app__no_answer',
      'mcp__talos-app__fleet_send',
      'mcp__talos-app__fleet_status',
    ])
    for (const other of [deps(), deps({ fleetLead: false })])
      expect(buildSdkThreadOptions(w.plan, other).allowedTools).toEqual([
        'mcp__talos-app__read_inbound',
        'mcp__talos-app__reply',
        'mcp__talos-app__no_answer',
      ])
  })

  // A pane in an agent folder with no MCP list loads the folder's .mcp.json, and a fresh folder makes Claude Code stop on "approve a
  // project MCP server" (a real SDK->CLI milestone run). With a list (even an empty one) both runtimes are strict: only the worker's
  // own file, so the folder's .mcp.json is never read and nothing asks.
  onCaseExactTmp(
    'a thread with an MCP list is strict on the pane and the SDK alike: the worker’s own file only',
    () => {
      const w = world(({ talosHome }) => {
        const configPath = workerMcpConfigPath(talosHome, 'trip')
        mkdirSync(join(configPath, '..'), { recursive: true })
        writeFileSync(configPath, JSON.stringify({ mcpServers: SERVERS }))
        return {
          mcpConfigPath: null,
          mcp: {
            configPath,
            configJSON: '{}',
            allowed: [],
            missing: [],
            refused: [],
            denyRules: [MCP_CONNECTOR_DENY],
            ownFolder: {},
            refusal: null,
            disabledPlugins: [],
          },
        }
      })
      const own = workerMcpConfigPath(w.i.talosHome, 'trip')
      expect(w.spec.args).toContain('--strict-mcp-config')
      expect(w.spec.args).toContain(`--mcp-config=${own}`)
      const o = buildSdkThreadOptions(w.plan, deps())
      expect(o.strictMcpConfig).toBe(true)
      expect(o.extraArgs?.['mcp-config']).toBe(own)
    },
  )

  onCaseExactTmp('a resume is `resume`, never a new session id', () => {
    const w = world({ resume: true })
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.resume).toBe(w.i.sessionId)
    expect(o.sessionId).toBeUndefined()
  })

  onCaseExactTmp('keeps the explicit MCP setting on resume and pins auto tool search in the child', () => {
    const w = world({ resume: true })
    w.plan.launch.env.MCP_CONNECTION_NONBLOCKING = '1'
    w.plan.launch.env.ENABLE_TOOL_SEARCH = 'auto:10'
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.env?.MCP_CONNECTION_NONBLOCKING).toBe('1')
    expect(o.env?.ENABLE_TOOL_SEARCH).toBe('true')
    expect(w.plan.launch.env.ENABLE_TOOL_SEARCH).toBe('auto:10')
  })

  onCaseExactTmp('a resume of a cut turn keeps the plan’s resume-turn variables in the child environment', () => {
    const w = world({ resume: true, resumeTurn: true })
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.env?.CLAUDE_CODE_RESUME_INTERRUPTED_TURN).toBe('1')
    expect(o.env).toEqual({ ...w.spec.env, MCP_CONNECTION_NONBLOCKING: '0' })
  })

  onCaseExactTmp(
    'setting sources are all three unless the plan narrows them (a folder outside the agent folder: user only)',
    () => {
      const open = buildSdkThreadOptions(world().plan, deps())
      expect(open.settingSources).toEqual(['user', 'project', 'local'])
      const narrow = world({ settingSources: 'user', cwd: null })
      const o = buildSdkThreadOptions(narrow.plan, deps())
      expect(o.settingSources).toEqual(['user'])
    },
  )

  onCaseExactTmp(
    'the permission mode is the thread’s ceiling: the plan’s flag, else the default mode in its settings',
    () => {
      const w = world({
        permissionFlag: '--permission-mode=acceptEdits',
        main: { permissionArgs: ['--permission-mode=acceptEdits'], defaultMode: null, mcpServers: [], denyRules: [] },
      })
      expect(buildSdkThreadOptions(w.plan, deps()).permissionMode).toBe('acceptEdits')
      // no flag: the settings carry Main's mode as the default mode (built-in default when Main names none)
      const d = world()
      const written = JSON.parse(d.plan.settingsJSON).permissions.defaultMode
      expect(buildSdkThreadOptions(d.plan, deps()).permissionMode).toBe(written)
      const plan: LaunchPlan = { ...d.plan, settingsJSON: JSON.stringify({ permissions: { defaultMode: 'plan' } }) }
      expect(buildSdkThreadOptions(plan, deps()).permissionMode).toBe('plan')
    },
  )

  onCaseExactTmp('takes both CLI spellings of an explicit permission mode ahead of the settings', () => {
    const w = world()
    for (const args of [['--permission-mode', 'auto'], ['--permission-mode=auto']]) {
      const launch = { ...w.plan.launch, argv: [...w.plan.launch.argv, ...args] }
      const options = buildSdkThreadOptions({ ...w.plan, launch }, deps())
      expect(options.permissionMode).toBe('auto')
      expect(options.extraArgs).not.toHaveProperty('permission-mode')
    }
  })

  onCaseExactTmp('a new thread inherits the setup choice over a conflicting settings mode', () => {
    for (const [args, mode] of [
      [['--permission-mode', 'auto'], 'auto'],
      [['--permission-mode', 'default'], 'default'],
      [['--dangerously-skip-permissions'], 'bypassPermissions'],
    ] as const) {
      const w = world({
        permissionFlag: mode === 'bypassPermissions' ? '--dangerously-skip-permissions' : null,
        main: { permissionArgs: [...args], defaultMode: 'plan', mcpServers: [], denyRules: [] },
      })
      expect(buildSdkThreadOptions(w.plan, deps()).permissionMode).toBe(mode)
    }
  })

  onCaseExactTmp('a launch that skips permissions says so the SDK’s way; nothing else does', () => {
    const w = world({
      permissionFlag: '--dangerously-skip-permissions',
      main: { permissionArgs: ['--dangerously-skip-permissions'], defaultMode: null, mcpServers: [], denyRules: [] },
    })
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.permissionMode).toBe('bypassPermissions')
    expect(o.allowDangerouslySkipPermissions).toBe(true)
    expect(buildSdkThreadOptions(world().plan, deps()).allowDangerouslySkipPermissions).toBeUndefined()
  })

  onCaseExactTmp(
    'leaves canUseTool to the runner and has no bare mode, and refuses a plan that asks for --bare',
    () => {
      const w = world()
      const o = buildSdkThreadOptions(w.plan, deps()) as Record<string, unknown>
      expect('canUseTool' in o).toBe(false) // the runner adds it, per thread (can-use-tool.ts)
      expect(JSON.stringify(o)).not.toContain('bare')
      const bare: LaunchPlan = { ...w.plan, launch: { ...w.plan.launch, argv: [...w.plan.launch.argv, '--bare'] } }
      expect(() => buildSdkThreadOptions(bare, deps())).toThrow(SdkOptionsRefused)
    },
  )

  onCaseExactTmp('the executable is the installed claude’s real file (a link is followed)', () => {
    const w = world()
    const real = join(w.root, 'versions-2.1.9')
    writeFileSync(real, '#!/bin/sh\n', { mode: 0o755 })
    const link = join(w.root, 'claude')
    symlinkSync(real, link)
    const plan: LaunchPlan = { ...w.plan, launch: { ...w.plan.launch, argv: [link, ...w.plan.launch.argv.slice(1)] } }
    const o = buildSdkThreadOptions(plan, { audit: () => {} })
    expect(o.pathToClaudeCodeExecutable).toBe(real)
  })

  onCaseExactTmp(
    'a plan with no MCP file is still strict: a headless child must never start the folder’s own .mcp.json servers (fails closed)',
    () => {
      const w = world({ mcpConfigPath: null })
      const o = buildSdkThreadOptions(w.plan, deps())
      expect(o.strictMcpConfig).toBe(true)
      expect(o.mcpServers).toBeUndefined() // no inline list either: nothing is offered
      expect(o.extraArgs).toEqual({ name: 'talos-trip' })
    },
  )

  onCaseExactTmp(
    'the worker preamble reaches the preset prompt as its append text, and no append flag rides along',
    () => {
      const w = world({ preamble: 'You are the Trip thread.' })
      expect(w.plan.launch.argv.some((a) => a.startsWith('--append-system-prompt='))).toBe(true)
      const o = buildSdkThreadOptions(w.plan, deps())
      expect(o.systemPrompt).toEqual({
        type: 'preset',
        preset: 'claude_code',
        append: 'You are the Trip thread.',
        snapshot: false,
      })
      expect(Object.keys(o.extraArgs ?? {}).filter((k) => k.includes('append'))).toEqual([])
    },
  )

  onCaseExactTmp('outside the agent folder the append text is the worker’s system-prompt file, read now', () => {
    const other = join(tmp(), 'other')
    mkdirSync(other)
    const w = world({ systemPromptFile: true, cwd: other, settingSources: 'user' })
    const file = `${w.i.talosHome}/workers/trip/system-prompt.md`
    expect(w.plan.launch.argv).toContain(`--append-system-prompt-file=${file}`)
    const readFile = (p: string) => (p === file ? 'PREAMBLE AND INSTRUCTIONS' : readFileSync(p, 'utf8'))
    const o = buildSdkThreadOptions(w.plan, deps({ readFile }))
    expect(o.systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code', append: 'PREAMBLE AND INSTRUCTIONS' })
    expect(Object.keys(o.extraArgs ?? {}).filter((k) => k.includes('append'))).toEqual([])
    // a file that cannot be read refuses the start: the session would run without its instructions
    const unreadable = (p: string) => (p === file ? null : '{"mcpServers":{}}')
    expect(() => buildSdkThreadOptions(w.plan, deps({ readFile: unreadable }))).toThrow(SdkOptionsRefused)
  })

  onCaseExactTmp(
    'never sets CLAUDE_CODE_SKIP_PROMPT_HISTORY (a session that skips it is not saved, and rollback needs it saved)',
    () => {
      const o = buildSdkThreadOptions(world().plan, deps())
      expect(Object.keys(o.env ?? {})).not.toContain('CLAUDE_CODE_SKIP_PROMPT_HISTORY')
    },
  )

  onCaseExactTmp(
    'an MCP file that cannot be read refuses the start: a thread without its talos-app server would be deaf',
    () => {
      const w = world()
      expect(() => buildSdkThreadOptions(w.plan, deps({ readFile: () => null }))).toThrow(SdkOptionsRefused)
      expect(() => buildSdkThreadOptions(w.plan, deps({ readFile: () => '{}' }))).toThrow(SdkOptionsRefused)
    },
  )
})

describe('buildSdkThreadOptions: the owner’s login pays', () => {
  const planWith = (w: ReturnType<typeof world>, env: Record<string, string>): LaunchPlan => ({
    ...w.plan,
    launch: { ...w.plan.launch, env: { ...w.plan.launch.env, ...env } },
  })

  onCaseExactTmp(
    'takes every key, provider and endpoint variable out of the child environment, with one audit line that has no value',
    () => {
      const w = world()
      const plan = planWith(w, {
        ANTHROPIC_API_KEY: 'sk-secret-1',
        ANTHROPIC_AUTH_TOKEN: 'tok-secret-2',
        ANTHROPIC_BASE_URL: 'https://example.invalid',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_VERTEX: '1',
        CLAUDE_CODE_USE_FOUNDRY: '1',
        AWS_BEARER_TOKEN_BEDROCK: 'aws-secret-3',
      })
      const o = buildSdkThreadOptions(plan, deps())
      expect(o.env).toEqual(w.spec.env)
      expect(audits.length).toBe(1)
      expect(audits[0]?.[0]).toBe('sdk_billing_stripped')
      expect(audits[0]?.[1]).toEqual({
        thread: 'trip',
        vars: 'ANTHROPIC_API_KEY,ANTHROPIC_AUTH_TOKEN,ANTHROPIC_BASE_URL,CLAUDE_CODE_USE_BEDROCK,CLAUDE_CODE_USE_VERTEX,CLAUDE_CODE_USE_FOUNDRY,AWS_BEARER_TOKEN_BEDROCK',
      })
      expect(JSON.stringify(audits)).not.toContain('secret')
      expect(plan.launch.env.ANTHROPIC_API_KEY).toBe('sk-secret-1') // the plan itself was not touched
    },
  )

  onCaseExactTmp(
    'the settings file goes by its path, whatever the plan’s settings say (a key setting refuses the start in the runner)',
    () => {
      const w = world()
      const withHelper = { ...JSON.parse(w.plan.settingsJSON), apiKeyHelper: '/bin/key.sh' }
      const o = buildSdkThreadOptions({ ...w.plan, settingsJSON: JSON.stringify(withHelper) }, deps())
      expect(o.settings).toBe(`${w.i.talosHome}/workers/trip/settings.json`)
    },
  )
})

describe('buildSdkThreadOptions: the CLI’s environment', () => {
  onCaseExactTmp('drops TMUX, TMUX_PANE and TMUX_TMPDIR as the tmux host does, and nothing else', () => {
    const w = world()
    const env = { ...w.plan.launch.env, TMUX: '/t,1,0', TMUX_PANE: '%1', TMUX_TMPDIR: '/x', FOO: 'bar' }
    const o = buildSdkThreadOptions({ ...w.plan, launch: { ...w.plan.launch, env } }, deps())
    expect(Object.keys(o.env ?? {})).not.toContain('TMUX')
    expect(Object.keys(o.env ?? {})).not.toContain('TMUX_PANE')
    expect(Object.keys(o.env ?? {})).not.toContain('TMUX_TMPDIR')
    expect(o.env?.FOO).toBe('bar')
  })

  onCaseExactTmp('turns TALOS_APP_OAUTH_TOKEN_FILE into the token, in the child environment only', () => {
    const w = world()
    const file = join(w.root, 'claude-oauth-token')
    writeFileSync(file, 'tok-from-the-file-0123456789abcdef\n', { mode: 0o600 })
    const env = { ...w.plan.launch.env, TALOS_APP_OAUTH_TOKEN_FILE: file, CLAUDE_CODE_OAUTH_TOKEN: 'stale' }
    const plan: LaunchPlan = { ...w.plan, launch: { ...w.plan.launch, env } }
    const o = buildSdkThreadOptions(plan, deps())
    expect(o.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-from-the-file-0123456789abcdef')
    expect(Object.keys(o.env ?? {})).not.toContain('TALOS_APP_OAUTH_TOKEN_FILE')
    // never in an option that becomes an argument, never in an audit line
    expect(JSON.stringify({ ...o, env: undefined })).not.toContain('tok-from-the-file')
    expect(JSON.stringify(audits)).not.toContain('tok-from-the-file')
    // a file that is not one token line gives no token, and the inherited one is dropped too
    for (const bad of ['', 'two words']) {
      writeFileSync(file, bad, { mode: 0o600 })
      expect(buildSdkThreadOptions(plan, deps()).env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    }
    // a link is never followed
    rmSync(file)
    symlinkSync(join(w.root, 'mcp.json'), file)
    expect(buildSdkThreadOptions(plan, deps()).env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
  })
})
