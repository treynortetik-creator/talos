// The MCP part of a thread session's launch spec (worker-spec.ts): the arguments it carries and the checks validateSpec makes on them.
// A plan with a list is `--strict-mcp-config --mcp-config=<file> --no-chrome` with the connectors off. With the extra lock on (the OS
// sandbox) the file is Talos's own locked one (protocol lockedWorkerMcpConfigPath), and a plan with no list (`all`) is only
// `--strict-mcp-config --mcp-config=<file>`: the owner's servers are all in it, so no deny rule, plugin switch or connector switch goes with it.
import { realpathSync } from 'node:fs'
import {
  lockedWorkerMcpConfigPath,
  MCP_CONNECTOR_DENY,
  MCP_NEVER_OPEN,
  WORKER_MCP_APP,
  workerMcpConfigPath,
} from '@talos-app/protocol'
import type { WorkerMcpPlan } from './worker-mcp.ts'
import type { WorkerSpecError } from './worker-spec.ts'

type Json = Record<string, unknown>
type No = (code: WorkerSpecError, detail: string) => never

/**
 * The project MCP servers a worker pane approves in advance (settings `enabledMcpjsonServers`): Talos's own server and nothing else, and
 * ONLY in the agent folder, whose `.mcp.json` is Talos's own. An agent folder nobody approved would otherwise stop the pane on Claude
 * Code's "approve a project MCP server" prompt, and the session never reads its inbox (a real SDK-to-CLI run). Approval is by NAME, so in
 * a thread's own folder it would also approve a `.mcp.json` entry called `talos-app` that runs anything: there the server comes from
 * the generated `--mcp-config`, which needs no approval. Any other project server still asks. A Talos distro's settings only narrow, so
 * it carries none.
 */
export const PROJECT_MCP_APPROVED: readonly string[] = [WORKER_MCP_APP]

/** `settings` with the project-server approval a plain worker in the agent folder carries. */
export const withProjectMcpApproval = (settings: Json): Json => ({
  ...settings,
  enabledMcpjsonServers: [...PROJECT_MCP_APPROVED],
})

/**
 * Whether the session's folder (`cwd`, already its real path) is the agent folder: the two real paths equal, exactly (no case folding,
 * so a folder that only differs in case is another folder), a subfolder is not. An agent folder that cannot be resolved is none.
 */
export function isAgentFolder(cwd: string, agentDir: string): boolean {
  try {
    const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)
    return trim(realpathSync(cwd)) === trim(realpathSync(agentDir))
  } catch {
    return false
  }
}

/**
 * The last check on a spec's `enabledMcpjsonServers`. Wherever it is present it is exactly PROJECT_MCP_APPROVED (never wider, never another
 * server). `rooted` is the supervisor's own word: true on a Talos distro (settings only narrow: none), false on a plain worker.
 * `inAgentFolder` is the supervisor's own read of the folder (`isAgentFolder`): a plain worker carries it exactly there and nowhere else.
 * undefined in the planner's internal call, which knows neither (present must be exact, absent is allowed).
 */
export function checkProjectMcpApproval(
  settings: Json,
  rooted: boolean | undefined,
  inAgentFolder: boolean | undefined,
  no: No,
): void {
  const have = settings.enabledMcpjsonServers
  if (have !== undefined && JSON.stringify(have) !== JSON.stringify(PROJECT_MCP_APPROVED))
    no('forbidden_env', 'enabledMcpjsonServers must approve talos-app and no other project server')
  if (rooted === true && have !== undefined)
    no('forbidden_env', 'a Talos distro’s settings carry no enabledMcpjsonServers')
  if (rooted === false && inAgentFolder === true && have === undefined)
    no('forbidden_env', 'enabledMcpjsonServers must approve talos-app in the agent folder')
  if (rooted === false && inAgentFolder === false && have !== undefined)
    no('forbidden_env', 'enabledMcpjsonServers must not approve talos-app outside the agent folder')
}

/** The two uses of the project-server approval in worker-spec.ts: written into the settings, and held by the last check. */
export const projectMcp = { apply: withProjectMcpApproval, check: checkProjectMcpApproval }

/** The arguments a plan adds, in their place. */
export const mcpArgs = (mcp: WorkerMcpPlan): string[] => [
  '--strict-mcp-config',
  `--mcp-config=${mcp.configPath}`,
  ...(mcp.all ? [] : ['--no-chrome']),
]

/** Does the launch keep claude.ai connectors from being fetched with the variable (a plan with a list, not the lock's list-less one)? */
export const connectorsOff = (mcp: WorkerMcpPlan | null | undefined): boolean => !!mcp && !mcp.all

/**
 * The plan's arguments are exactly mcpArgs, at `k`, with the path the supervisor itself knows (never the plan's word alone). The
 * lock is the supervisor's own read (`locked`): a locked start has a locked plan, and no other does. Returns the index after them.
 */
export function checkMcpArgs(
  mcp: WorkerMcpPlan,
  args: readonly string[],
  k: number,
  o: { home: string; threadId: string; locked: boolean },
  no: No,
): number {
  if (!!mcp.locked !== o.locked)
    no('forbidden_arg', 'the MCP file must be the locked one exactly when the extra lock is on')
  if (mcp.all && !o.locked) no('forbidden_arg', 'a list-less MCP plan is for the extra lock only')
  const own = o.locked ? lockedWorkerMcpConfigPath(o.home, o.threadId) : workerMcpConfigPath(o.home, o.threadId)
  if (mcp.configPath !== own) no('forbidden_arg', '--mcp-config must be the worker’s own MCP file')
  const want = mcpArgs(mcp)
  if (want.some((w, n) => args[k + n] !== w))
    no('forbidden_arg', 'the MCP list: --strict-mcp-config --mcp-config=<its file> [--no-chrome], once, in its place')
  return k + want.length
}

/** What a plan with a list asks of the settings: its plugin switches, the connectors and browser servers denied, and its deny rules. */
export function checkMcpSettings(
  mcp: WorkerMcpPlan,
  settings: Json,
  plugins: Json,
  isInstructionPlugin: (key: string) => boolean,
  no: No,
): void {
  if (mcp.all) return
  for (const key of mcp.disabledPlugins)
    if (!isInstructionPlugin(key) && plugins[key] !== false) no('forbidden_env', 'enabledPlugins')
  if (settings.disableClaudeAiConnectors !== true) no('forbidden_env', 'disableClaudeAiConnectors')
  const denied = Array.isArray(settings.deniedMcpServers) ? (settings.deniedMcpServers as unknown[]) : []
  for (const n of MCP_NEVER_OPEN)
    if (!denied.some((d) => (d as Json | null)?.serverName === n)) no('forbidden_env', 'deniedMcpServers')
  const deny = (settings.permissions as Json | undefined)?.deny
  for (const r of [...mcp.denyRules, MCP_CONNECTOR_DENY])
    if (!Array.isArray(deny) || !deny.includes(r)) no('forbidden_env', 'the MCP deny rules')
}
