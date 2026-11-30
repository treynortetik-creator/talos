// The "Always allow" tool rules in a thread worker's settings file (permissions.allow), and the check that the finished file carries exactly
// the rules it should: the state file's own two (worker-spec.ts addThreadState) and the thread's stored rules, nothing else. The rules
// are Claude Code's own rule strings, so Claude Code's engine alone decides which call they cover (always-allow-tools.ts).

import { stateFileAllowRules, withGuards } from './worker-policy.ts'
import type { WorkerInputs } from './worker-spec.ts'

type Json = Record<string, unknown>

/** What a worker's `permissions.allow` is to hold: the thread-state file's rules (when that hook is registered) and the thread's stored rules. */
export function workerAllowRules(
  i: Pick<WorkerInputs, 'permissionHook' | 'rooted' | 'agentDir' | 'threadId' | 'alwaysAllow'>,
): string[] {
  // a Talos distro's settings only narrow (rootedHookOnly): no allow rule is ever written there
  if (i.rooted) return []
  const state = i.permissionHook.state ? stateFileAllowRules(i.agentDir, i.threadId) : []
  return [...new Set([...state, ...(i.alwaysAllow ?? [])])]
}

/** `perms.allow` with the stored rules added (a union); a reason when `allow` is not a list of rules. */
export function addAlwaysAllow(perms: Json, rules: readonly string[]): string | null {
  if (rules.length === 0) return null
  const had = perms.allow
  if (had !== undefined && (!Array.isArray(had) || !had.every((r) => typeof r === 'string')))
    return 'the settings permissions.allow is not a list of rules'
  perms.allow = [...new Set([...((had as string[] | undefined) ?? []), ...rules])]
  return null
}

/** The allow rules the owner's installed guards file carries (they ride in every session's settings as they are); none when it has none or cannot be read. */
export function guardsAllowRules(talosHome: string): string[] {
  const allow = (withGuards({}, talosHome)?.permissions as Json | undefined)?.allow
  return Array.isArray(allow) ? allow.filter((r): r is string => typeof r === 'string') : []
}

/** Why the settings' `permissions.allow` is not exactly `expected` (as a set); null when it is. */
export function allowProblem(settings: Json, expected: readonly string[]): string | null {
  const perms = settings.permissions as Json | undefined
  const have = perms?.allow
  if (have !== undefined && (!Array.isArray(have) || !have.every((r) => typeof r === 'string')))
    return 'permissions.allow is not a list of rules'
  const got = new Set((have as string[] | undefined) ?? [])
  const want = new Set(expected)
  const extra = [...got].filter((r) => !want.has(r))
  if (extra.length > 0) return `permissions.allow carries a rule the supervisor did not write: ${extra[0]}`
  const lost = [...want].filter((r) => !got.has(r))
  if (lost.length > 0) return `permissions.allow lost a rule the supervisor wrote: ${lost[0]}`
  return null
}
