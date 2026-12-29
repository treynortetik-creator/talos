// The SDK options of a thread session are the CLI launch plan's, field by field (src/sdk-thread/options.ts). The plan here is the
// real one: buildWorkerSpec's argv, env, cwd and settings for a thread, so a flag the launch gains later shows up as a stray
// argument or an extraArgs entry, never as a silent difference.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MCP_CONNECTOR_DENY, workerMcpConfigPath } from '@talos-app/protocol'
import { buildSdkThreadOptions, type LaunchPlan, SdkOptionsRefused } from '../../src/sdk-thread/options.ts'
import { CHANNEL_TOOLS } from '../../src/supervisor/worker-allow.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, type WorkerInputs } from '../../src/supervisor/worker-spec.ts'
import { testTempDir } from '../temp-dirs.ts'

// a Mac's temp folder folds case, which a pane's plan refuses: here the probe says it does not
const realStat = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
afterEach(() => {
  fsProbe.stat = realStat
})

const SERVERS = {
  'talos-app': { command: '/usr/bin/talos-app', args: ['mcp'], env: { TALOS_APP_HOME: '/nohome/alex/.talos' } },
}

function world(overArg: Partial<WorkerInputs> | ((d: { talosHome: string }) => Partial<WorkerInputs>) = {}) {
  const root = realpathSync(testTempDir('talos-sdkopt-'))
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
    baseEnv: { PATH: '/usr/bin', HOME: '/nohome/alex', CLAUDE_CONFIG_DIR: '/nohome/alex/.claude-work' },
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

describe('buildSdkThreadOptions: the CLI plan, field by field', () => {
  it('allows exactly the worker’s channel tools and Help, in the default mode too (a headless child has nobody to ask)', () => {
    const w = world({ main: { permissionArgs: [], defaultMode: 'default', mcpServers: [], denyRules: [] } })
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.permissionMode).toBe('default')
    const names = 'read_inbound reply no_answer talos_help job_steps card card_result set_status wake_me'
    const both = names.split(' ').map((t) => `mcp__talos-app__${t}`)
    expect(o.allowedTools).toEqual(both)
    // the settings file carries the same rules
    const allow = (JSON.parse(w.plan.settingsJSON) as { permissions: { allow?: string[] } }).permissions.allow ?? []
    for (const t of both) expect(allow).toContain(t)
    expect(allow.filter((r) => r.startsWith('mcp__'))).toEqual(both)
  })

  it('fleet_send and fleet_status are allowed for the fleet lead thread only', () => {
    const w = world()
    expect(buildSdkThreadOptions(w.plan, deps({ fleetLead: true })).allowedTools).toEqual([
      ...CHANNEL_TOOLS,
      'mcp__talos-app__fleet_send',
      'mcp__talos-app__fleet_status',
    ])
    for (const other of [deps(), deps({ fleetLead: false })])
      expect(buildSdkThreadOptions(w.plan, other).allowedTools).toEqual([...CHANNEL_TOOLS])
  })

  // A pane in an agent folder with no MCP list loads the folder's .mcp.json, and a fresh folder makes Claude Code stop on "approve a
  // project MCP server" (a real SDK->CLI milestone run). With a list (even an empty one) both runtimes are strict: only the worker's
  // own file, so the folder's .mcp.json is never read and nothing asks.
  it('a thread with an MCP list is strict on the pane and the SDK alike: the worker’s own file only', () => {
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
  })

  it('the permission mode is the thread’s ceiling: the plan’s flag, else the default mode in its settings', () => {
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
  })

  it('a new thread inherits the setup choice over a conflicting settings mode', () => {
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

  it('a launch that skips permissions says so the SDK’s way; nothing else does', () => {
    const w = world({
      permissionFlag: '--dangerously-skip-permissions',
      main: { permissionArgs: ['--dangerously-skip-permissions'], defaultMode: null, mcpServers: [], denyRules: [] },
    })
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.permissionMode).toBe('bypassPermissions')
    expect(o.allowDangerouslySkipPermissions).toBe(true)
    expect(buildSdkThreadOptions(world().plan, deps()).allowDangerouslySkipPermissions).toBeUndefined()
  })

  it('a plan with no MCP file is still strict: a headless child must never start the folder’s own .mcp.json servers (fails closed)', () => {
    const w = world({ mcpConfigPath: null })
    const o = buildSdkThreadOptions(w.plan, deps())
    expect(o.strictMcpConfig).toBe(true)
    expect(o.mcpServers).toBeUndefined() // no inline list either: nothing is offered
    expect(o.extraArgs).toEqual({ name: 'talos-trip' })
  })

  it('an MCP file that cannot be read refuses the start: a thread without its talos-app server would be deaf', () => {
    const w = world()
    expect(() => buildSdkThreadOptions(w.plan, deps({ readFile: () => null }))).toThrow(SdkOptionsRefused)
    expect(() => buildSdkThreadOptions(w.plan, deps({ readFile: () => '{}' }))).toThrow(SdkOptionsRefused)
  })
})

describe('buildSdkThreadOptions: the owner’s login pays', () => {
  const planWith = (w: ReturnType<typeof world>, env: Record<string, string>): LaunchPlan => ({
    ...w.plan,
    launch: { ...w.plan.launch, env: { ...w.plan.launch.env, ...env } },
  })

  it('takes every key, provider and endpoint variable out of the child environment, with one audit line that has no value', () => {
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
  })
})
