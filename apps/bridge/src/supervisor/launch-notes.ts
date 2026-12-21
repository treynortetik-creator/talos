// What Main's launch says about itself, where the launch is made (worker-policy.ts mainArgsWithGuards): the audit line for what the
// guards missed, and, when config.json could not be read, one audit line (which way the extra lock was kept) and, only when it was kept
// on, one plain notice.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

/** The one plain line for servers the extra lock left out: each by name with its reason (one of Talos's own fixed sentences: at most a flag or a variable name in it, never a path, a command or a value). */
export const mcpLeftOutLine = (left: ReadonlyArray<{ name: string; why: string }>): string =>
  `The extra lock left out ${left.length === 1 ? 'this MCP server' : 'these MCP servers'}: ${left.map((l) => `${l.name} (${l.why})`).join('; ')}`

/** Whether the extra lock is applied to Main's current launch: false while it runs with the owner's own `--settings` (sayLaunch sets it). */
export const mainLock = { applied: true }

/**
 * Whether the extra lock is applied to Main's current launch. Linux/WSL: `sayLaunch` sets `mainLock`. Mac: the app starts Main, so it writes
 * `guards/main-lock.json` (`{"applied":false}`) when Main runs with the owner's own `--settings` and removes it at any other start.
 */
export function mainLockApplied(home: string): boolean {
  if (!mainLock.applied) return false
  try {
    const j = JSON.parse(readFileSync(join(home, 'guards', 'main-lock.json'), 'utf8')) as { applied?: unknown }
    return j.applied !== false
  } catch {
    return true
  }
}

/** The plain lines the owner was told once in this run (a launch's `once` lines): each line once. */
export const onceTold = new Set<string>()

/** True the first time this run hears this line. */
export function claimOnce(line: string): boolean {
  if (onceTold.has(line)) return false
  onceTold.add(line)
  return true
}

export function sayLaunch(
  r: MainLaunch,
  d: { audit: (e: string, f?: Record<string, string>) => void; tell?: (e: MainEvent) => void },
): void {
  mainLock.applied = !r.unlocked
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
  for (const line of r.once ?? []) if (claimOnce(line)) d.tell?.({ kind: 'lock_note', text: line })
  const out = r.mcp?.leftOut ?? []
  if (out.length > 0) {
    d.audit('mcp_left_out', { servers: out.join(', ') })
    if (claimLeftOut(out)) d.tell?.({ kind: 'lock_note', text: mcpLeftOutLine(r.mcp?.left ?? []) })
  }
  for (const n of r.mcp?.notes ?? []) d.audit('mcp_flags_folded', { why: n })
}
