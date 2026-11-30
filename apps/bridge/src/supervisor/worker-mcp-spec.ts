// The MCP part of a thread session's launch spec (worker-spec.ts): the arguments it carries and the checks validateSpec makes on them.
// A plan with a list is `--strict-mcp-config --mcp-config=<file> --no-chrome` with the connectors off. With the extra lock on (the OS
// sandbox) the file is Talos's own locked one (protocol lockedWorkerMcpConfigPath), and a plan with no list (`all`) is only
// `--strict-mcp-config --mcp-config=<file>`: the owner's servers are all in it, so no deny rule, plugin switch or connector switch goes with it.
import { lockedWorkerMcpConfigPath, MCP_CONNECTOR_DENY, MCP_NEVER_OPEN, workerMcpConfigPath } from '@talos-app/protocol'
import type { WorkerMcpPlan } from './worker-mcp.ts'
import type { WorkerSpecError } from './worker-spec.ts'

type Json = Record<string, unknown>
type No = (code: WorkerSpecError, detail: string) => never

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
