// Pure helpers for the session sheet, the header chip and the `/` picker (docs/CLAUDE-CODE.md C4.5). No policy lives here:
// routes, grammars and model rules come from @talos-app/protocol.
import {
  type AgentConfigT,
  type CommandSourceT,
  fixedBuiltinCommands,
  type InventoryCommandT,
  isKnownBuiltin,
  isShadowedBuiltin,
  leadThreadFor,
  type PalettePlan,
  type SessionInventoryT,
  type SessionStateT,
  type ThreadT,
} from '@talos-app/protocol'
import { dayForm } from '../../lib/format.ts'
import { type Spend, spendOf, spendSpoken } from './spend.ts'
import type { ContextKind, ThreadContext } from './threadContext.ts'

/** Fresh = the bridge heartbeats every 10 s; three missed beats and the mod counts as gone. */
export const MOD_FRESH_MS = 45_000
/** An SDK thread's list is sent again every 60 s: one not sent for two beats is gone (the Mac only stops sending it). The relay's KEPT_THREAD_LIST_MS is the same. */
export const THREAD_LIST_FRESH_MS = 120_000
/** Above the bridge's 45 s backstop; compact and clear may run for minutes, so their backstop is 5 min (R3, R4). */
export const CONTROL_TIMEOUT_MS = 60_000
export const SLOW_CONTROL_TIMEOUT_MS = 330_000
export const NO_ANSWER_TEXT = 'The Mac did not answer'
export const NO_CONTROLS_TEXT = "The controls for your agent aren't available right now."
/** For a thread's own agent; Main's way is the computer's own (`hostSteps().modQuiet`). */
export const RESTART_THREAD_AGENT = `If it doesn't answer you, restart it in the thread's settings, under "Its own agent". That stops what it is doing.`

export function isModOnline(state: SessionStateT | undefined, nowMs: number): boolean {
  if (state?.source !== 'mod' || state.capabilities.length === 0) return false
  const at = Date.parse(state.at)
  return Number.isFinite(at) && nowMs - at <= MOD_FRESH_MS
}

/** absent: nothing known · other: hooks/statusline data, read-only · offline: a mod that lapsed · live. */
export type Phase = 'absent' | 'other' | 'offline' | 'live'
export function sdkMainControls(state: SessionStateT | undefined) {
  return (
    state?.scope === 'main' &&
    state.source === 'hooks' &&
    (state.capabilities.includes('stop') || state.capabilities.includes('compact'))
  )
}
/**
 * Whether Main is on the SDK, whatever it can do right now: between runs its state lists no control at all (`capabilities: []`), so
 * sdkMainControls is false then. Only the SDK host's state is Main's own and hooks-sourced.
 */
export const isSdkMain = (state: SessionStateT | undefined): boolean =>
  state?.scope === 'main' && state.source === 'hooks'
export function phaseOf(state: SessionStateT | undefined, modOnline: boolean, now: number): Phase {
  if (!state) return 'absent'
  if (sdkMainControls(state)) return now - Date.parse(state.at) <= MOD_FRESH_MS ? 'live' : 'offline'
  if (state.source !== 'mod') return 'other'
  return modOnline ? 'live' : 'offline'
}

// ---- usage rows ---------------------------------------------------------------------------------------------------

const clampPct = (n: number) => Math.min(100, Math.max(0, n))
const round = (n: number) => Math.round(n)

/** Percent USED of a rate-limit window, the same direction as the context meter. `undefined` = no reading yet. Only the weekly window is shown: the 5-hour limit is gone, and a peer that still sends it is read and ignored. */
export function usedPct(state: SessionStateT | undefined, kind: 'seven_day'): number | undefined {
  const w = state?.rate_limits.find((r) => r.kind === kind)
  return w?.percent === undefined ? undefined : round(clampPct(w.percent))
}
/** A meter is in the warning zone from this much used (15% left or less). */
export const WARN_USED_PCT = 85
export function resetsAt(state: SessionStateT | undefined, kind: 'seven_day'): string | undefined {
  return state?.rate_limits.find((r) => r.kind === kind)?.resets_at
}

export { USAGE_AGE_AFTER_MS, USAGE_DIM_AFTER_MS, usageAge } from './usageAge.ts'

export function contextUsed(
  state: SessionStateT | undefined,
): { used: number; tokens?: number; window?: number } | undefined {
  const c = state?.context
  if (!c) return undefined
  const pct =
    c.percent !== undefined ? c.percent : c.tokens !== undefined && c.window ? (c.tokens / c.window) * 100 : undefined
  if (pct === undefined) return undefined
  return {
    used: round(clampPct(pct)),
    ...(c.tokens !== undefined ? { tokens: c.tokens } : {}),
    ...(c.window ? { window: c.window } : {}),
  }
}

export function compactTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

/**
 * "resets 4:10 PM" (today), "resets Mon" (within six calendar days), "resets Nov 3"; '' when there is no time. Calendar
 * days (lib/format.ts dayForm), not 7 × 24 h: a reset next Wednesday an hour earlier is "Nov 4", never "Wed" on a Wednesday.
 */
export function resetWords(iso: string | undefined, nowMs: number, weekday: 'short' | 'long' = 'short'): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const d = new Date(t)
  const form = dayForm(t, nowMs)
  if (form === 'today') return `resets ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
  if (form === 'weekday' && t > nowMs) return `resets ${d.toLocaleDateString([], { weekday })}`
  return `resets ${d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(form === 'year' ? { year: 'numeric' } : {}) })}`
}

/** What the chip and the panel say for a thread session that is not running and has no reading. */
export const CTX_NOT_RUNNING_TEXT = 'not running'
/** Said beside a reading from a session that is parked or stopped. */
export const CTX_LAST_KNOWN_TEXT = 'last known'

/**
 * The header chip: what you need without opening the sheet. Weekly comes from `state` (main's, carrying the newest reading of any session); the context
 * comes from `view` when the open thread has a session of its own, otherwise from `state` too.
 */
export function chipParts(
  state: SessionStateT | undefined,
  view?: ThreadContext,
): { week?: number; spend?: Spend; ctx?: number; kind?: ContextKind } | undefined {
  const kind = view?.kind
  if (!state && !view?.ctx && kind !== 'off') return undefined
  // a company spend limit, when there is a reading, is shown instead of the weekly figure (spend.ts)
  const spend = spendOf(state)
  const week = spend ? undefined : usedPct(state, 'seven_day')
  const ctx = (view ? view.ctx : contextUsed(state))?.used
  if (week === undefined && spend === undefined && ctx === undefined && kind !== 'off') return undefined
  return {
    ...(week !== undefined ? { week } : {}),
    ...(spend ? { spend } : {}),
    ...(ctx !== undefined ? { ctx } : {}),
    ...(kind ? { kind } : {}),
  }
}

/** The spoken reading of the usage numbers, e.g. "weekly usage 60% used, context 31% used". Empty when nothing is known. */
export function usageLabel(parts: ReturnType<typeof chipParts>, phase: Phase): string {
  return [
    parts?.week !== undefined ? `weekly usage ${parts.week}% used` : null,
    parts?.spend ? spendSpoken(parts.spend) : null,
    parts?.ctx !== undefined
      ? `context ${parts.ctx}% used${parts.kind === 'last' ? `, ${CTX_LAST_KNOWN_TEXT}` : ''}`
      : parts?.kind === 'off'
        ? `context ${CTX_NOT_RUNNING_TEXT}`
        : null,
    phase === 'offline' ? 'not connected' : null,
  ]
    .filter(Boolean)
    .join(', ')
}

// ---- commands -----------------------------------------------------------------------------------------------------

/**
 * SDK Main types every command its session lists into its own stream (a skill and a custom command too), but a control frame carries
 * the source `builtin` only, and the check of a typed command finds its name in the list as a built-in. So for that check each row
 * reads as one; a name the session does not list still fails.
 */
export function typedCommandList(inv: SessionInventoryT | undefined): SessionInventoryT | undefined {
  return (
    inv && {
      ...inv,
      commands: inv.commands.map((c) => ({ ...c, source: 'builtin' as const, route: 'local_only' as const })),
    }
  )
}

/**
 * The list a signed `type_command` is pre-checked on. A typed skill carries its row's own source and is judged on the real list.
 * A built-in (or a skill for a bridge that does not list SESSION_TYPE_SKILL_FEATURE, which reads every typed name as one) is
 * judged on the list read as built-ins.
 */
export function typedListFor(
  inv: SessionInventoryT | undefined,
  f: { action: string; source?: string },
  typesIntoSession: boolean,
): SessionInventoryT | undefined {
  return f.action === 'type_command' && f.source === undefined && typesIntoSession ? typedCommandList(inv) : inv
}

/** The source a picked skill's frame names: its row's own, never `builtin` (a built-in's frame needs none). */
export function skillSourceOf(pick: { source: string }): CommandSourceT | undefined {
  return pick.source === 'builtin' ? undefined : (pick.source as CommandSourceT)
}

/**
 * The `/` list of the SDK session that answers `threadId` (the thread's own, or its parent's), or undefined: none was sent for it, or the
 * lead is no longer an SDK thread (`isSdk` says so), whatever list an earlier connection left behind.
 */
export function threadListOf(
  config: AgentConfigT | null | undefined,
  lists: Readonly<Record<string, SessionInventoryT>>,
  threadId: string,
  isSdk: (lead: ThreadT | undefined) => boolean,
): SessionInventoryT | undefined {
  const lead = config ? leadThreadFor(config, threadId) : undefined
  return lead && isSdk(config?.threads.find((t) => t.id === lead)) ? lists[lead] : undefined
}

/** A skill or custom command on SDK Main: typed into the session's stream as its own slash command, never sent as inbox text. */
export function typedPlan(pick: { name: string; args: string }): Extract<PalettePlan, { action: 'type_command' }> {
  const args = pick.args.trim()
  return { ok: true, kind: 'control', action: 'type_command', command: pick.name, ...(args ? { args } : {}) }
}

/**
 * What a hand-typed "/name args" runs, or null when it goes out as a message. A built-in the list holds only as a built-in; and on
 * SDK Main also a name its session lists once as a skill or custom command (runPalette types it). A built-in the session's list
 * leaves out (`/status` on the SDK) is still a command, whatever Main's state says at that moment: runPalette says it isn't available,
 * and the agent never gets it as text.
 */
export function typedPick(text: string, inv: SessionInventoryT | undefined, sdkMain: boolean) {
  const m = /^\/(\S+)(?:\s+(.*))?$/s.exec(text.trim())
  if (!m) return null
  const name = m[1] as string
  const same: InventoryCommandT[] = (inv?.commands ?? fixedBuiltinCommands()).filter((c) => c.name === name)
  const only = sdkMain && same.length === 1 ? same[0] : undefined
  const builtin =
    (same.some((c) => c.source === 'builtin') && !same.some((c) => c.source !== 'builtin')) ||
    (inv !== undefined && same.length === 0 && isKnownBuiltin(name))
  if (!only && !builtin) return null
  return { source: only?.source ?? 'builtin', name, args: (m[2] ?? '').trim() }
}

/** The words a command row shows, in one place: the picker, the palette and the Session panel all read them. */
export const COMMAND_WORDS = {
  runsHere: 'Runs here',
  typed: 'Typed in for you',
  message: 'Sends as message',
  macOnly: 'At the Mac only',
  shadowed: (name: string) => `Runs the built-in /${name}`,
} as const

/**
 * How a command runs from here, one rule for the composer's `/` picker, the palette and the Session panel. A built-in the mod
 * runs (and the mod is online) runs here; every other built-in is typed into the session's pane by the Mac; a skill or plugin
 * command goes as a message. Nothing is disabled: a built-in is never refused for where the owner is. A built-in whose name a
 * skill or plugin also uses is typed, with a warning on the row ("Runs the built-in /name").
 */
export function commandRun(
  cmd: InventoryCommandT,
  modOnline: boolean,
  all: readonly InventoryCommandT[] = [],
): { text: string; tone: 'ok' | 'neutral'; warning: string } {
  if (cmd.source !== 'builtin')
    return {
      text: cmd.at_mac_only ? COMMAND_WORDS.macOnly : COMMAND_WORDS.message,
      tone: 'neutral',
      warning: '',
    }
  const shadowed = isShadowedBuiltin(all, cmd.name)
  if (cmd.route === 'control' && modOnline && !shadowed)
    return { text: COMMAND_WORDS.runsHere, tone: 'ok', warning: '' }
  return { text: COMMAND_WORDS.typed, tone: 'neutral', warning: shadowed ? COMMAND_WORDS.shadowed(cmd.name) : '' }
}

/**
 * The picker's and the palette's row state: the badge, any warning, and whether it is blocked. A built-in is never blocked; only
 * a skill the engine marks "at the Mac only" is (it asks for a person at the keyboard).
 */
export function commandBlock(
  cmd: InventoryCommandT,
  modOnline: boolean,
  all: readonly InventoryCommandT[] = [],
): { disabled: boolean; reason: string; badge: string; warning: string } {
  const r = commandRun(cmd, modOnline, all)
  const blocked = cmd.source !== 'builtin' && cmd.at_mac_only === true
  return { disabled: blocked, reason: blocked ? 'At the Mac only' : '', badge: r.text, warning: r.warning }
}

/** Shown, and nothing sent, when this Mac's bridge is too old to type a command into the session. */
export const NEEDS_UPDATE_TEXT = 'Your Mac needs the update to run this here'

export const GROUPS: ReadonlyArray<{ source: InventoryCommandT['source']; label: string }> = [
  { source: 'builtin', label: 'Built-in' },
  { source: 'user', label: 'Skills' },
  { source: 'plugin', label: 'Plugins' },
  { source: 'mcp', label: 'Tool commands' },
]

export function groupCommands(cmds: readonly InventoryCommandT[]) {
  return GROUPS.map((g) => ({ ...g, items: cmds.filter((c) => c.source === g.source) })).filter(
    (g) => g.items.length > 0,
  )
}

/**
 * The `/` list for what was typed. Only a query that starts with `/` lists anything. It matches the NAME only (never the
 * description), by substring: the name itself first, then names that start with the text, in list order, then the other names that
 * contain it. "/" alone lists everything. The top row is what Enter runs, so "/review" is never answered by "/review-pr".
 */
export function filterCommands(cmds: readonly InventoryCommandT[], query: string, limit = 60): InventoryCommandT[] {
  const typed = query.trimStart()
  if (!typed.startsWith('/')) return []
  const q = typed.slice(1).trim().toLowerCase()
  if (!q) return cmds.slice(0, limit)
  const asTyped = typed.slice(1).trim()
  const same: InventoryCommandT[] = []
  const sameLetters: InventoryCommandT[] = []
  const starts: InventoryCommandT[] = []
  const has: InventoryCommandT[] = []
  for (const c of cmds) {
    const name = c.name.toLowerCase()
    if (c.name === asTyped) same.push(c)
    else if (name === q) sameLetters.push(c)
    else if (name.startsWith(q)) starts.push(c)
    else if (name.includes(q)) has.push(c)
  }
  return [...same, ...sameLetters, ...starts, ...has].slice(0, limit)
}

export function routeBadge(
  c: InventoryCommandT,
  modOnline = true,
  all: readonly InventoryCommandT[] = [],
): { text: string; tone: 'ok' | 'neutral' | 'warn' } {
  const r = commandRun(c, modOnline, all)
  return { text: r.text, tone: r.tone }
}

export const MODEL_LABELS: Record<string, string> = { default: 'Default', best: 'Best', fable: 'Fable' }
export const titleCase = (s: string) => MODEL_LABELS[s] ?? s.charAt(0).toUpperCase() + s.slice(1)
