// The stored "Always allow" tool rules of one scope, as the rule strings Claude Code reads (packages/protocol always-allow-tools.ts),
// for the settings file of the session that scope names: Main's `--settings` (guards/main-launch.ts) and a thread worker's own file
// (supervisor/worker-allow.ts). Read from config.json at the moment a session is launched, so a rule the owner removed is gone from the
// next file written. A file that cannot be read gives no rules: the session then asks, which is the safe side.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AgentConfigT,
  AlwaysToolList,
  alwaysToolRuleStrings,
  MAIN_SCOPE,
  projectRelativeRule,
} from '@talos-app/protocol'
import { nyxAllowRules } from './nyx-agents/entry.ts'
import { grantedToolEntries } from './tripwire.ts'

/**
 * The rule strings for `scope`, read from `<home>/config.json` (or through `read`, a test seam), and only when the list is the one the
 * owner granted (`granted`, a test seam; default tripwire.ts `grantedToolEntries`). Never throws.
 */
export function alwaysAllowRules(
  home: string,
  scope: string,
  read?: (path: string) => string | null,
  granted: <T extends { tool: string; content: string; scope: string }>(
    home: string,
    list: readonly T[],
  ) => T[] = grantedToolEntries,
  /** Where the rules go: a settings `file` (a single-`/` file rule is left out: there it means the file's own folder) or `flags`. */
  where: 'file' | 'flags' = 'file',
): string[] {
  try {
    const path = join(home, 'config.json')
    const text = read ? read(path) : readFileSync(path, 'utf8')
    if (text === null) return []
    const raw = JSON.parse(text) as { always_allow_tools?: unknown } | null
    // only the rules the owner granted with his own tap (tripwire.ts granted_tools); any other entry is left out, so that session asks
    const list = granted(home, AlwaysToolList.parse(raw?.always_allow_tools) ?? [])
    const stored = alwaysToolRuleStrings(where === 'file' ? list.filter((e) => !projectRelativeRule(e)) : list, scope)
    // Nyx's two read tools, for an agent the owner approved for Nyx: they ask no card
    return [...stored, ...nyxAllowRules(home, scope).filter((r) => !stored.includes(r))]
  } catch {
    return []
  }
}

/**
 * A worker's rules: its own thread's scope. A thread whose id is `main` has none (that scope is the main session's: a thread called
 * `main` must never be handed Main's rules).
 */
export const workerAlwaysRules = (home: string, threadId: string): string[] =>
  threadId === MAIN_SCOPE ? [] : alwaysAllowRules(home, threadId)

/**
 * The config with the stored rules of a thread that is no longer in it dropped (every write of config.json goes through here): a thread
 * made later under the same id must never inherit the rules of the one that was removed. Rules of `main` stay.
 */
export function withoutGoneThreadRules(c: AgentConfigT): AgentConfigT {
  const list = c.always_allow_tools
  if (!list || list.length === 0) return c
  const ids = new Set(c.threads.map((t) => t.id))
  const kept = list.filter((e) => e.scope === MAIN_SCOPE || ids.has(e.scope))
  return kept.length === list.length ? c : { ...c, always_allow_tools: kept }
}
