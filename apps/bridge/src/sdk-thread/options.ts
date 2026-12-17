// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The Agent SDK options of one thread session, built FROM the CLI launch plan (`launch.plan()`, a WorkerPlan) and from nothing
// else: every field below is read out of the plan's argv, env, cwd and settings, so the SDK session and the pane session of the same
// thread cannot drift apart (the same settings file with the same permission hook, guards, deny rules and OS sandbox; the same
// MCP file; the same login folder). A flag this file has no field for goes to `extraArgs` unchanged, never dropped.
//
// Three fields are not read from the plan, on purpose: `allowedTools` (the worker's two channel tools, below), and from T3's options
// builder `tools` (the Claude Code preset, pinned, with no way for a caller to widen it) and `includePartialMessages` (true, so the
// stream carries its partial events). T3's `title` is not set: the plan's own `--name talos-<id>` already names the session, the same
// name the pane gets, and a second name would only fight it (and the SDK ignores a title on a resume).
//
// Nothing secret or long goes into the child's arguments: the MCP list and the settings go by the path the plan names
// (`extraArgs['mcp-config']`, `settings`), the worker's prompt text goes in the SDK's initialize message (`systemPrompt.append`), and
// the owner's token-file login goes into the child's environment only.
//
// Billing: the session runs on the owner's own login, as the pane does. So the key, provider and endpoint variables (BILLING_ENV) are
// taken out of the child's environment, with one audit line that names them (never a value). The settings the child loads are
// checked by the runner (checks.ts), which refuses a start that would bill per token. No `--bare` (it ignores the login) and no
// `canUseTool` here: the runner adds its own per thread (can-use-tool.ts), and the hooks still decide first.
import { readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { Options, PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import type { WorkerPlan } from '@talos-app/protocol'
import { realFileSync } from '../real-file.ts'
import { OAUTH_TOKEN_ENV, OAUTH_TOKEN_FILE, OAUTH_TOKEN_FILE_ENV, readOAuthToken } from '../supervisor/oauth-token.ts'
import { clean as cleanLaunchEnv } from '../supervisor/tmux-host.ts'
import { CHANNEL_TOOLS, fleetToolsFor } from '../supervisor/worker-allow.ts'
import { BILLING_ENV } from './checks.ts'
import { claudeQueryEnvironment, claudeToolSearchOverride } from './query-environment.ts'

export type LaunchPlan = Extract<WorkerPlan, { launch: unknown }>

export class SdkOptionsRefused extends Error {}

/** T3's CLAUDE_CODE_PRESET_TOOLS: the tools preset every session is pinned to. */
const CLAUDE_CODE_PRESET_TOOLS = { type: 'preset', preset: 'claude_code' } as const

export type SdkOptionDeps = {
  audit: (event: string, fields?: Record<string, string>) => void
  /** The installed claude's real file (default: realFileSync). */
  realFile?: (p: string) => string
  /** A file's text, or null (default: a plain read). */
  readFile?: (p: string) => string | null
  /** The thread is the fleet lead (config session_opts.fleet_lead): `fleet_send` is pre-allowed too. Absent: only the channel tools. */
  fleetLead?: boolean
}

const MODES: readonly string[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/** The thread's id, from the launch's session name (`t-<thread>`). */
export const threadOfLaunch = (session: string): string => session.replace(/^t-/, '')

/** The owner's token, from the plan's token file (as the tmux launch reads it: a plain file, never a link); undefined when there is none to use. */
function tokenFrom(file: string): string | undefined {
  if (basename(file) !== OAUTH_TOKEN_FILE) return undefined
  const r = readOAuthToken(dirname(file))
  return 'token' in r ? r.token : undefined
}

export function buildSdkThreadOptions(plan: LaunchPlan, deps: SdkOptionDeps): Options {
  const { argv, env: planEnv } = plan.launch
  const thread = threadOfLaunch(plan.launch.session)
  const program = argv[0]
  if (!program) throw new SdkOptionsRefused('the plan has no program')
  if (argv.includes('--bare')) throw new SdkOptionsRefused('--bare ignores the login: an SDK thread never uses it')
  const realFile = deps.realFile ?? realFileSync
  const readFile = deps.readFile ?? readText

  let settingsArg: string | undefined
  let settingSources: string | undefined
  let model: string | undefined
  let permissionFlag: PermissionMode | undefined
  let allowBypass = false
  let resume: string | undefined
  let sessionId: string | undefined
  let mcpFile: string | undefined
  let appendText: string | undefined
  let appendFile: string | undefined
  let snapshot: boolean | undefined
  const extra: Record<string, string | null> = {}
  // --plugin-dir may repeat; extraArgs holds one value per flag, so each goes to the SDK's plugins list in order
  const plugins: { type: 'local'; path: string }[] = []
  // --add-dir takes a list (`--add-dir <directories...>`): every value up to the next flag is one more directory
  const addDirs: string[] = []
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string
    const next = () => rest[++i] as string
    if (a === '--settings') settingsArg = next()
    else if (a === '--resume') resume = next()
    else if (a === '--session-id') sessionId = next()
    else if (a === '--strict-mcp-config')
      continue // always strict anyway
    else if (a === '--dangerously-skip-permissions') {
      permissionFlag = 'bypassPermissions'
      allowBypass = true
    } else if (a === '--allow-dangerously-skip-permissions') allowBypass = true
    else if (a === '--permission-mode' || a.startsWith('--permission-mode=')) {
      const m = a === '--permission-mode' ? next() : a.slice('--permission-mode='.length)
      permissionFlag = (MODES.includes(m) ? m : 'default') as PermissionMode
    } else if (a.startsWith('--setting-sources=')) settingSources = a.slice('--setting-sources='.length)
    else if (a.startsWith('--model=')) model = a.slice('--model='.length)
    else if (a.startsWith('--mcp-config=')) mcpFile = a.slice('--mcp-config='.length)
    else if (a.startsWith('--append-system-prompt-file=')) appendFile = a.slice('--append-system-prompt-file='.length)
    else if (a.startsWith('--append-system-prompt=')) appendText = a.slice('--append-system-prompt='.length)
    else if (a.startsWith('--system-prompt-snapshot=')) snapshot = a.slice('--system-prompt-snapshot='.length) !== 'off'
    else if (a === '--plugin-dir' && rest[i + 1] !== undefined) plugins.push({ type: 'local', path: next() })
    else if (a === '--add-dir') {
      while (rest[i + 1] !== undefined && !(rest[i + 1] as string).startsWith('--')) addDirs.push(next())
    } else if (a.startsWith('--add-dir=')) addDirs.push(a.slice('--add-dir='.length))
    else if (a.startsWith('--plugin-dir=')) plugins.push({ type: 'local', path: a.slice('--plugin-dir='.length) })
    else if (a.startsWith('--')) {
      // anything else rides along as the CLI had it
      const eq = a.indexOf('=')
      if (eq > 0) extra[a.slice(2, eq)] = a.slice(eq + 1)
      else if (rest[i + 1] !== undefined && !(rest[i + 1] as string).startsWith('--')) extra[a.slice(2)] = next()
      else extra[a.slice(2)] = null
    } else throw new SdkOptionsRefused(`a stray argument in the plan: ${a}`)
  }

  // the settings go by the plan's own file; a key or provider setting in it (or in any source the child loads) refuses the start in the runner
  type PlanSettings = { permissions?: { defaultMode?: unknown } }
  const parsed = ((): PlanSettings | null => {
    try {
      return JSON.parse(plan.settingsJSON) as PlanSettings
    } catch {
      return null
    }
  })()

  // the ceiling: the launch flag, else the default mode in the settings the plan wrote (Main's own mode), else the built-in default
  const fromSettings = (parsed?.permissions?.defaultMode ?? null) as string | null
  const permissionMode: PermissionMode =
    permissionFlag ?? (fromSettings && MODES.includes(fromSettings) ? (fromSettings as PermissionMode) : 'default')

  // the CLI's environment cleanup (tmux-host's clean), its token-file login (the token into the child only), then the billing strip
  const env: Record<string, string> = cleanLaunchEnv(planEnv)
  const tokenFile = env[OAUTH_TOKEN_FILE_ENV]
  delete env[OAUTH_TOKEN_FILE_ENV]
  delete env[OAUTH_TOKEN_ENV]
  const token = tokenFile ? tokenFrom(tokenFile) : undefined
  if (token) env[OAUTH_TOKEN_ENV] = token
  const stripped: string[] = BILLING_ENV.filter((k) => Object.hasOwn(env, k))
  for (const k of stripped) delete env[k]
  if (stripped.length > 0) deps.audit('sdk_billing_stripped', { thread, vars: stripped.join(',') })

  const toolSearch = claudeToolSearchOverride(env.ENABLE_TOOL_SEARCH)
  if (toolSearch !== undefined) env.ENABLE_TOOL_SEARCH = toolSearch

  // the MCP list: the plan's file by path (it must be readable and have servers: a thread without its talos-app server would be deaf)
  if (mcpFile !== undefined) {
    const text = readFile(mcpFile)
    if (text === null) throw new SdkOptionsRefused(`the MCP config ${mcpFile} cannot be read`)
    let servers: unknown
    try {
      servers = (JSON.parse(text) as { mcpServers?: unknown } | null)?.mcpServers
    } catch {
      throw new SdkOptionsRefused(`the MCP config ${mcpFile} is not JSON`)
    }
    if (!servers || typeof servers !== 'object' || Array.isArray(servers))
      throw new SdkOptionsRefused(`the MCP config ${mcpFile} has no servers`)
    extra['mcp-config'] = mcpFile
  }

  // the worker's prompt text (the preamble, outside the agent folder the instruction files too): the CLI's own prompt with it appended
  let append = appendText
  if (appendFile !== undefined) {
    const text = readFile(resolve(plan.cwd, appendFile))
    if (text === null) throw new SdkOptionsRefused(`the worker's prompt file ${appendFile} cannot be read`)
    append = text
  }

  // Always strict, fail closed. The plan's own MCP file is the whole list: a headless child starts every project server in the folder's
  // .mcp.json that nobody answered for (a pane asks first). A plan with no file (the planner refuses an SDK start it cannot give one) would
  // offer nothing, never the folder's servers.
  const sources = (settingSources === undefined ? 'user,project,local' : settingSources).split(',').filter(Boolean)
  return {
    cwd: plan.cwd,
    pathToClaudeCodeExecutable: realFile(program),
    settingSources: sources as NonNullable<Options['settingSources']>,
    permissionMode,
    ...(allowBypass ? { allowDangerouslySkipPermissions: true } : {}),
    // The one deliberate exception to "options come from the plan only": the worker's two channel tools. A headless child has no
    // permission prompt tool, so a tool no allow rule covers is refused, and a rooted (Talos distro) plan's settings may not carry
    // an allow key. These are the worker's own inbox and reply, nothing else (worker-allow.ts CHANNEL_TOOLS).
    allowedTools: [...CHANNEL_TOOLS, ...fleetToolsFor(deps)],
    env: claudeQueryEnvironment(env, false, undefined, resume !== undefined),
    ...(settingsArg !== undefined ? { settings: settingsArg } : {}),
    strictMcpConfig: true,
    ...(model !== undefined ? { model } : {}),
    tools: { ...CLAUDE_CODE_PRESET_TOOLS },
    includePartialMessages: true,
    ...(resume !== undefined ? { resume } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      ...(append !== undefined ? { append } : {}),
      ...(snapshot !== undefined ? { snapshot } : {}),
    },
    ...(plugins.length > 0 ? { plugins } : {}),
    ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
    ...(Object.keys(extra).length > 0 ? { extraArgs: extra } : {}),
  } as Options
}
