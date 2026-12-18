// What the SDK child is started with, next to the CLI plan it is built from (F2): the same settings sources in both folder cases
// (inside the agent folder and outside it), and the child's real argv, as the real SDK builds it, holds no secret and no inline MCP
// JSON. The SDK's `query()` is the real one; only its spawn hook is ours, and it starts nothing (a stub process), so no model and no
// sign-in is involved.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSdkThreadOptions, type LaunchPlan } from '../../src/sdk-thread/options.ts'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, type WorkerInputs } from '../../src/supervisor/worker-spec.ts'
import { sdkSpawn } from './sdk-spawn.ts'

// skip: the fence refuses a case-folding temp folder (a Mac); Mac thread sessions are the Swift app's job
const onCaseExactTmp = it.skipIf(foldsCase(realpathSync(tmpdir())))

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SECRET_KEY = 'sk' + '-ant-secret-key-1'
const SECRET_MCP = 'mcp-secret-value-2'
const SECRET_TOKEN = 'oauth-token-secret-0123456789abcdef'
const PREAMBLE = 'You are the Trip thread: preamble text that is not an argument.'

function world(over: Partial<WorkerInputs> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkpar-')))
  dirs.push(root)
  const agentDir = join(root, 'agent')
  const talosHome = join(root, 'talos')
  mkdirSync(agentDir)
  mkdirSync(talosHome)
  const mcp = join(root, 'mcp.json')
  writeFileSync(
    mcp,
    JSON.stringify({
      mcpServers: { 'talos-app': { command: '/usr/bin/talos-app', args: ['mcp'], env: { K: SECRET_MCP } } },
    }),
  )
  const tokenFile = join(talosHome, 'claude-oauth-token')
  writeFileSync(tokenFile, `${SECRET_TOKEN}\n`, { mode: 0o600 })
  const i: WorkerInputs = {
    threadId: 'trip',
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    claudePath: '/usr/bin/claude',
    permissionHook: { script: join(talosHome, 'workers', '_hook', 'permission-relay.py'), python: '/usr/bin/python3' },
    baseEnv: {
      PATH: '/usr/bin',
      HOME: '/home/alex',
      ANTHROPIC_API_KEY: SECRET_KEY,
      TALOS_APP_OAUTH_TOKEN_FILE: tokenFile,
    },
    talosHome,
    agentDir,
    cwd: null,
    parentCwd: null,
    model: 'sonnet',
    effort: null,
    nonce: 'ab'.repeat(16),
    permissionFlag: null,
    preamble: PREAMBLE,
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

/** A flag's value as the SDK writes it: `--flag value` or `--flag=value`. */
const after = (args: string[], flag: string): string | undefined => {
  const i = args.findIndex((a) => a === flag || a.startsWith(`${flag}=`))
  if (i < 0) return undefined
  return args[i]?.startsWith(`${flag}=`) ? args[i]?.slice(flag.length + 1) : args[i + 1]
}

describe('the SDK child’s launch, next to the CLI plan', () => {
  onCaseExactTmp(
    'inside the agent folder: the CLI’s default settings sources (user, project, local) reach the child',
    async () => {
      const w = world()
      expect(w.spec.args.some((a) => a.startsWith('--setting-sources'))).toBe(false)
      const o = buildSdkThreadOptions(w.plan, { audit: () => {}, realFile: (p) => p })
      expect(o.settingSources).toEqual(['user', 'project', 'local'])
      const spawned = await sdkSpawn(o)
      expect(after(spawned.args, '--setting-sources')).toBe('user,project,local')
    },
  )

  onCaseExactTmp(
    'outside the agent folder: the user’s settings only, as the CLI’s --setting-sources=user says',
    async () => {
      const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkpar-other-')))
      dirs.push(elsewhere)
      const w = world({ cwd: elsewhere, settingSources: 'user', systemPromptFile: true })
      mkdirSync(join(w.i.talosHome, 'workers', 'trip'), { recursive: true })
      writeFileSync(join(w.i.talosHome, 'workers', 'trip', 'system-prompt.md'), PREAMBLE)
      expect(w.spec.args).toContain('--setting-sources=user')
      const o = buildSdkThreadOptions(w.plan, { audit: () => {}, realFile: (p) => p })
      expect(o.settingSources).toEqual(['user'])
      const spawned = await sdkSpawn(o)
      expect(after(spawned.args, '--setting-sources')).toBe('user')
    },
  )

  onCaseExactTmp(
    'the real argv holds no secret and no inline MCP JSON: the MCP list and the settings go by path, the prompt by the init message',
    async () => {
      const w = world()
      const o = buildSdkThreadOptions(w.plan, { audit: () => {}, realFile: (p) => p })
      const spawned = await sdkSpawn(o)
      const argv = spawned.args
      expect(after(argv, '--mcp-config')).toBe(w.mcp)
      expect(after(argv, '--settings')).toBe(`${w.i.talosHome}/workers/trip/settings.json`)
      const text = argv.join('\n')
      for (const secret of [SECRET_KEY, SECRET_MCP, SECRET_TOKEN]) expect(text).not.toContain(secret)
      expect(argv.some((a) => a.trimStart().startsWith('{') || a.includes('"mcpServers"'))).toBe(false)
      expect(text).not.toContain('append-system-prompt')
      expect(text).not.toContain(PREAMBLE)
      // the login rides in the environment of the child only, and the key is not there at all
      expect(spawned.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRET_TOKEN)
      expect(spawned.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(spawned.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY).toBeUndefined()
    },
  )

  onCaseExactTmp(
    'the command the real SDK runs is the installed claude (the plan’s program), never its own bundled binary',
    async () => {
      const w = world()
      const o = buildSdkThreadOptions(w.plan, { audit: () => {}, realFile: (p) => p })
      expect(o.pathToClaudeCodeExecutable).toBe(w.spec.program)
      const spawned = await sdkSpawn(o)
      expect(spawned.command).toBe(w.spec.program)
      expect(spawned.command).not.toContain('node_modules')
      expect(spawned.command).not.toContain('claude-agent-sdk')
      // a plan with no program is refused: the SDK is never left to look for its own binary
      const empty = { ...w.plan, launch: { ...w.plan.launch, argv: [] } }
      expect(() => buildSdkThreadOptions(empty, { audit: () => {}, realFile: (p) => p })).toThrow(
        'the plan has no program',
      )
    },
  )
})
