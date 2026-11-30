// What Main's launch says about itself, where the launch is made (worker-policy.ts mainArgsWithGuards): the audit line for what the
// guards missed, and, when config.json could not be read, one audit line (which way the extra lock was kept) and, only when it was kept
// on, one plain notice.
import type { MainLaunch } from '../guards/main-launch.ts'
import type { MainEvent } from './notices.ts'

/** The sets of left-out MCP server names the owner was told about in this run: each set once. */
const leftOutTold = new Set<string>()

/** True the first time this run hears this set of left-out names (one notice per run per set, for Main and for threads alike). */
export function claimLeftOut(names: readonly string[]): boolean {
  const set = [...names].sort().join(',')
  if (leftOutTold.has(set)) return false
  leftOutTold.add(set)
  return true
}

/** The one plain line for servers the extra lock left out (names only, never a command or a value). */
export const mcpLeftOutLine = (names: readonly string[]): string =>
  `The extra lock left out ${names.length === 1 ? 'this MCP server' : 'these MCP servers'} because ${names.length === 1 ? 'it' : 'they'} didn't pass its check: ${names.join(', ')}`

export function sayLaunch(
  r: MainLaunch,
  d: { audit: (e: string, f?: Record<string, string>) => void; tell?: (e: MainEvent) => void },
): void {
  if (r.warnings.length) d.audit('guards_not_applied', { why: r.warnings.join('; ') })
  if (r.unreadable)
    d.audit('os_sandbox_config_unreadable', {
      why: r.unreadable.why,
      lock: r.unreadable.keptOn ? 'kept on' : 'kept off',
    })
  if (r.notRecorded)
    d.audit('os_sandbox_record_failed', {
      why: 'the lock is on but could not be written down as the last good reading',
    })
  if (r.note) d.tell?.({ kind: 'lock_note', text: r.note })
  const out = r.mcp?.leftOut ?? []
  if (out.length > 0) {
    d.audit('mcp_left_out', { servers: out.join(', ') })
    if (claimLeftOut(out)) d.tell?.({ kind: 'lock_note', text: mcpLeftOutLine(out) })
  }
  for (const n of r.mcp?.notes ?? []) d.audit('mcp_flags_folded', { why: n })
}
