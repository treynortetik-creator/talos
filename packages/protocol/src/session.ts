// Session visibility and control (docs/CLAUDE-CODE.md C2, C4, C7, C8.1). Owned by WP-C0.5: every schema, enum and
// rule the bridge (WP-C1/C2/C3/C7), the mod and the app share. Outbound models are strict; engine data (what the mod
// reads from Claude Code) is parsed leniently by sessionStateFromEngine/inventoryCommandsFromEngine. Every rule fails
// closed: unknown means refused (bridge) or greyed (app).
import { z } from 'zod'
import { ModelValue } from './config.ts'
import { ErrorCode, type ErrorCodeT } from './errors.ts'
import { IsoTs, Sha256Ref, ThreadId, Ulid } from './ids.ts'
import { AgentsSnapshot, type AgentsSnapshotT, isLiveAgentStatus } from './session-agents.ts'

export const CLAUDE_CODE_MIN_VERSION = '2.1.304'
/** Bridge `hello.client.features` entries (echoed in `presence.features`); the app shows nothing without them. */
export const SESSION_FEATURE = 'session/1'
export const PERMISSION_FEATURE = 'permission/1'
/** The bridge reads `session.control {action:'type_command'}`. An older bridge reads it as a forged frame, so the app sends it only when listed. */
export const SESSION_TYPE_COMMAND_FEATURE = 'session-type-command/1'
/** The bridge reads a `type_command` whose `source` is the listed row's own (a skill or plugin command), not only `builtin`. An older bridge refuses that frame, so the app sends it only when listed. */
export const SESSION_TYPE_SKILL_FEATURE = 'session-type-skill/1'

export const CONTROL_STALE_MS = 120_000
/** A control stamped further in the future than this is stale too (a wrong phone clock must not stretch the window). */
export const CONTROL_CLOCK_SKEW_MS = 30_000
export const MODEL_SWITCH_TIMEOUT_MS = 15_000
export const SESSIONS_POLL_MS = 15_000
export const MOD_SYNC_INTERVAL_MS = 2_000
/** No sync for this long = no live mod: a new `talos_mod_hello` is allowed (and rotates the key). */
export const MOD_LIVE_WINDOW_MS = 30_000
export const MAX_CONTROL_ARGS = 500

// ---- state and inventory (C2.2) ----------------------------------------------------------------------------------

export const SESSION_CAPABILITIES = [
  'stop',
  'compact',
  'command',
  'clear',
  'model',
  'effort',
  'inventory',
  'permission_close',
  'sessions',
  // docs/SUBAGENTS.md: the agents panel (`$.agent.list()` plus the mod's hooks) and its Stop (`TaskStop` via $.tool.call).
  // Mod -> bridge only: the bridge publishes session.state through wireSessionState(), which drops these two.
  'agents',
  'agent_stop',
] as const
export const SessionCapability = z.enum(SESSION_CAPABILITIES)
export type SessionCapabilityT = z.infer<typeof SessionCapability>
/**
 * The capabilities every published app and relay since C2 knows. Their parser is a strict enum, so a `session.state`
 * listing anything else is refused whole, and so is the `ready` that carries it (an old cached app would never go
 * online). The bridge therefore publishes `session.state` through wireSessionState(), which keeps only these; newer
 * capabilities travel where old peers never look (the agents panel's `agent_stop` rides in `AgentsSnapshot.can_stop`).
 */
export const SESSION_CAPABILITIES_V1 = [
  'stop',
  'compact',
  'command',
  'clear',
  'model',
  'effort',
  'inventory',
  'permission_close',
  'sessions',
] as const satisfies readonly SessionCapabilityT[]
const isKnownCapability = (c: string): c is SessionCapabilityT =>
  (SESSION_CAPABILITIES as readonly string[]).includes(c)
/**
 * Read leniently: a capability this build does not know is dropped (and duplicates collapse), never fatal, so the NEXT
 * capability cannot take a newer app offline the way a strict enum would.
 */
const CapabilityList = z
  .array(z.string().max(40))
  .max(32)
  .default([])
  .transform((xs) => [...new Set(xs.filter(isKnownCapability))])
export const SessionSource = z.enum(['mod', 'hooks', 'statusline', 'agents_json'])

/** Which session a `session.state` describes (docs/OPTION-C.md 9.1). Absent = `main`. */
export const SessionScope = z.union([z.literal('main'), z.strictObject({ thread_id: ThreadId })])
export type SessionScopeT = z.infer<typeof SessionScope>

export const SessionState = z.strictObject({
  session_id: z.string().min(1).max(64),
  scope: SessionScope.optional(),
  source: SessionSource,
  capabilities: CapabilityList,
  version: z.string().max(40).optional(),
  model: z.strictObject({ id: z.string().max(80), display: z.string().max(40).optional() }).optional(),
  effort: z.string().max(16).optional(),
  permission_mode: z.string().max(24).optional(),
  busy: z.boolean().optional(),
  turn_id: z.string().max(64).optional(), // the running turn, for Stop
  /**
   * The thread the running turn is answering (SDK Main only), so Stop shows in that thread alone. Absent from an older bridge, and
   * from a turn that read no owner words. Sent only to a relay that lists SESSION_TURN_THREAD_FEATURE: an older relay or app reads
   * this object strictly and refuses the whole state.
   */
  turn_thread_id: z.string().max(64).optional(),
  compacting: z.boolean().optional(),
  stopped_at_mac: z.boolean().optional(), // "refused until the user's next input"
  context: z
    .strictObject({
      tokens: z.number().int().nonnegative().optional(),
      window: z.number().int().nonnegative().optional(),
      percent: z.number().min(0).max(100).optional(),
    })
    .optional(),
  cost_usd: z.number().nonnegative().optional(), // client-side list-price estimate
  rate_limits: z
    .array(
      z.strictObject({
        kind: z.string().max(24),
        percent: z.number().min(0).max(100).optional(),
        resets_at: IsoTs.optional(),
        /**
         * When the session that gave this reading last heard it from Claude Code (the Mac's clock). Sent only to a relay that
         * lists USAGE_AS_OF_FEATURE: an app built before it reads this object strictly and refuses the whole state.
         */
        as_of: IsoTs.optional(),
        /**
         * The company spend meter (kind `spend_limit`): dollars used and allowed in the period. Sent only to a relay that lists
         * USAGE_SPEND_FEATURE, for the same reason as `as_of`: an older app refuses the whole state.
         */
        used_usd: z.number().min(0).max(1e9).optional(),
        limit_usd: z.number().min(0).max(1e9).optional(),
        period: z.enum(['daily', 'weekly', 'monthly']).optional(),
        /**
         * `sdk`: the reading came from an SDK thread's own events, not a pane's status line. Bridge-side only (usage.json and the
         * bridge's own readings): the bridge strips it from every frame (`withoutSource`), so no relay or app ever sees it. A relay
         * feature for it would not fit: the relay's `ready` to a bridge is already at FEATURES_MAX_V1, and a new one there drops undo/1.
         */
        source: z.literal('sdk').optional(),
      }),
    )
    .max(6)
    .default([]),
  surfaces: z.array(z.string().max(24)).max(8).default([]),
  at: IsoTs,
})
export type SessionStateT = z.infer<typeof SessionState>
export type RateLimitT = SessionStateT['rate_limits'][number]

/**
 * Relay feature (`ready.features`): this relay and the app it serves read `rate_limits[].as_of`. Without it the bridge leaves
 * the field out, so an older relay or app still parses the state.
 */
export const USAGE_AS_OF_FEATURE = 'usage-as-of/1'

/**
 * Relay feature: this relay (and the app it serves) read `turn_thread_id`, the thread SDK Main's running turn answers. Without it the
 * bridge leaves the field out, so an older relay or app still parses the state, and busy and Stop keep working there.
 */
export const SESSION_TURN_THREAD_FEATURE = 'session-turn-thread/1'

/**
 * Relay and app feature: the bridge may send `session.thread_inventory`, the `/` list of one SDK thread's own session (skills and custom
 * commands included). The bridge lists it in its hello; a relay that knows it names it back in `ready` and passes the frame to the apps
 * whose hello listed it. Without it nothing new is sent, and the picker keeps the fixed list of built-ins in an SDK thread.
 */
export const SESSION_THREAD_COMMANDS_FEATURE = 'session-thread-commands/1'

/**
 * Relay feature: this relay and the app it serves read `rate_limits[].used_usd`, `limit_usd` and `period` (the company spend
 * meter). Without it the bridge leaves the three fields out.
 */
export const USAGE_SPEND_FEATURE = 'usage-spend/1'

/** The kind of the company spend limit's reading: it may pass 100 percent, which reads as 100 (the other kinds drop it). */
export const SPEND_LIMIT_KIND = 'spend_limit'
const SPEND_PERIODS = ['daily', 'weekly', 'monthly']
const dollars = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e9 ? v : undefined)
/** The percent of one window: 0..100, and for the spend limit anything above 100 is 100 (the meter must not vanish at the limit). */
function limitPercent(kind: unknown, v: unknown): number | undefined {
  const n = num(v)
  if (n === undefined || n < 0) return undefined
  return n <= 100 ? n : kind === SPEND_LIMIT_KIND ? 100 : undefined
}
/** The spend limit's own extras from a status line window: dollars when they are numbers in range, the period when it is a known one. */
const spendExtras = (kind: unknown, w: Record<string, unknown>) =>
  kind === SPEND_LIMIT_KIND
    ? pickDefined({
        used_usd: dollars(w.used_usd),
        limit_usd: dollars(w.limit_usd),
        period: SPEND_PERIODS.includes(w.period as string) ? (w.period as 'daily') : undefined,
      })
    : {}

/** The state as the bridge publishes it in `session.state`: capabilities limited to SESSION_CAPABILITIES_V1. */
export function wireSessionState(state: SessionStateT): SessionStateT {
  const v1: readonly string[] = SESSION_CAPABILITIES_V1
  return { ...state, capabilities: state.capabilities.filter((c) => v1.includes(c)) }
}

export const CommandSource = z.enum(['builtin', 'plugin', 'user', 'mcp'])
export type CommandSourceT = z.infer<typeof CommandSource>
export const CommandRoute = z.enum(['control', 'message', 'local_only'])
export type CommandRouteT = z.infer<typeof CommandRoute>
/** Command names as the engine lists them (`plugin:command` included). */
export const CommandName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,63}$/)

export const InventoryCommand = z.strictObject({
  name: CommandName,
  description: z.string().max(200),
  source: CommandSource,
  plugin: z.string().max(64).optional(),
  route: CommandRoute, // C4.2; computed by routeFor(), never taken from the engine
  /** `disable-model-invocation` skill: it won't run from the phone (C4.3). Absent when the mod can't tell. */
  at_mac_only: z.boolean().optional(),
})
export type InventoryCommandT = z.infer<typeof InventoryCommand>

export const SessionInventory = z.strictObject({
  commands: z.array(InventoryCommand).max(400),
  models: z
    .array(z.strictObject({ value: ModelValue, label: z.string().max(60), note: z.string().max(120).optional() }))
    .max(20),
  efforts: z.array(z.string().max(16)).max(8),
  mcp_servers: z
    .array(
      z.strictObject({ name: z.string().max(64), tools: z.number().int(), status: z.enum(['connected', 'unknown']) }),
    )
    .max(100),
  plugins: z
    .array(
      z.strictObject({
        name: z.string().max(80),
        enabled: z.boolean(),
        /** Set by the bridge, never the mod: an enabled plugin with a PermissionRequest or PreToolUse hook (the Settings list warns). */
        approves_tool_calls: z.boolean().optional(),
      }),
    )
    .max(200),
  codex: z
    .strictObject({ installed: z.boolean(), version: z.string().max(24).optional(), logged_in: z.boolean().optional() })
    .optional(),
  at: IsoTs,
})
export type SessionInventoryT = z.infer<typeof SessionInventory>

// ---- lenient engine parsing (review #6: "every field optional, .passthrough()") ---------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
const pickDefined = <T extends Record<string, unknown>>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

/**
 * Builds a SessionState from what the mod read off the engine (`$.session.*`, `$.session.usage()`), tolerating missing
 * and unknown fields and dropping any field of the wrong type or size. Only a missing session id fails.
 */
export function sessionStateFromEngine(
  raw: unknown,
  meta: { source: z.infer<typeof SessionSource>; capabilities: readonly SessionCapabilityT[]; at: string },
): { ok: true; state: SessionStateT } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: 'engine state is not an object' }
  const id = str(raw.id ?? raw.session_id ?? raw.sessionId, 64)
  if (!id) return { ok: false, reason: 'no session id' }
  const m = raw.model
  const modelId = typeof m === 'string' ? str(m, 80) : isObj(m) ? str(m.id, 80) : undefined
  const usage = isObj(raw.usage) ? raw.usage : {}
  const c = isObj(usage.context) ? usage.context : undefined
  const pct = (v: unknown) => {
    const n = num(v)
    return n !== undefined && n >= 0 && n <= 100 ? n : undefined
  }
  const ctx = c
    ? pickDefined({
        tokens: Number.isInteger(c.tokens) && (c.tokens as number) >= 0 ? (c.tokens as number) : undefined,
        window: Number.isInteger(c.window) && (c.window as number) >= 0 ? (c.window as number) : undefined,
        percent: pct(c.percent),
      })
    : undefined
  // mods reference, `$.session` row: rateLimits is a list of `{ kind, percentUsed, resetsAt }`
  const limits = Array.isArray(usage.rateLimits)
    ? (usage.rateLimits as unknown[])
        .filter(isObj)
        .map((l) =>
          pickDefined({
            kind: str(l.kind, 24),
            percent: limitPercent(l.kind, l.percentUsed),
            resets_at: toIsoTs(l.resetsAt),
          }),
        )
        .filter((l) => typeof l.kind === 'string')
        .slice(0, 6)
    : []
  // The docs name `cost` but not its shape: a number is read as US dollars, anything else is dropped (SMOKE S4).
  const cost = num(usage.cost)
  const surfaces = Array.isArray(raw.surfaces)
    ? (raw.surfaces as unknown[])
        .map((s) => str(s, 24))
        .filter((s): s is string => !!s)
        .slice(0, 8)
    : []
  const display = isObj(m) ? str(m.display ?? m.displayName, 40) : undefined
  const state = pickDefined({
    session_id: id,
    source: meta.source,
    capabilities: [...meta.capabilities],
    version: str(raw.version, 40),
    model: modelId ? pickDefined({ id: modelId, display }) : undefined,
    effort: str(raw.effort, 16),
    permission_mode: str(raw.permissionMode ?? raw.permission_mode, 24),
    busy: bool(raw.busy),
    turn_id: str(raw.turnId ?? raw.turn_id, 64),
    compacting: bool(raw.compacting),
    stopped_at_mac: bool(raw.stoppedAtMac ?? raw.stopped_at_mac),
    context: ctx && Object.keys(ctx).length > 0 ? ctx : undefined,
    cost_usd: cost !== undefined && cost >= 0 ? cost : undefined,
    rate_limits: limits,
    surfaces,
    at: meta.at,
  })
  const parsed = SessionState.safeParse(state)
  return parsed.success ? { ok: true, state: parsed.data } : { ok: false, reason: 'engine state did not fit' }
}

/**
 * A reset time as the engine or the status line gives it: an ISO string, epoch milliseconds, or epoch seconds (the
 * status line's `resets_at`). Anything else is dropped.
 */
export function toIsoTs(v: unknown): string | undefined {
  if (typeof v === 'string') return v.length <= 40 && IsoTs.safeParse(v).success ? v : undefined
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : undefined
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined
  const ms = v < 1e11 ? v * 1000 : v
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined
}

/**
 * Builds a SessionState from the status line JSON (statusline docs, "Available data"; source 'statusline', no
 * capabilities: the status line can't control anything). Missing windows and fields stay absent.
 */
export function sessionStateFromStatusline(
  raw: unknown,
  meta: { at: string },
): { ok: true; state: SessionStateT } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: 'status line JSON is not an object' }
  const id = str(raw.session_id, 64)
  if (!id) return { ok: false, reason: 'no session id' }
  const m = isObj(raw.model) ? raw.model : {}
  const cw = isObj(raw.context_window) ? raw.context_window : {}
  const pct = (v: unknown) => {
    const n = num(v)
    return n !== undefined && n >= 0 && n <= 100 ? n : undefined
  }
  const rl = isObj(raw.rate_limits) ? raw.rate_limits : {}
  const limits = Object.entries(rl)
    .filter((e): e is [string, Record<string, unknown>] => isObj(e[1]))
    .map(([kind, w]) =>
      pickDefined({
        kind: str(kind, 24),
        percent: limitPercent(kind, w.used_percentage),
        resets_at: toIsoTs(w.resets_at),
        ...spendExtras(kind, w),
      }),
    )
    .filter((l) => typeof l.kind === 'string')
    .slice(0, 6)
  const window = Number.isInteger(cw.context_window_size) ? (cw.context_window_size as number) : undefined
  const ctx = pickDefined({ window, percent: pct(cw.used_percentage) })
  const cost = isObj(raw.cost) ? num(raw.cost.total_cost_usd) : undefined
  const effort = isObj(raw.effort) ? str(raw.effort.level, 16) : undefined
  const modelId = str(m.id, 80)
  const state = pickDefined({
    session_id: id,
    source: 'statusline' as const,
    capabilities: [],
    version: str(raw.version, 40),
    model: modelId ? pickDefined({ id: modelId, display: str(m.display_name, 40) }) : undefined,
    effort,
    context: Object.keys(ctx).length > 0 ? ctx : undefined,
    cost_usd: cost !== undefined && cost >= 0 ? cost : undefined,
    rate_limits: limits,
    surfaces: [],
    at: meta.at,
  })
  const parsed = SessionState.safeParse(state)
  return parsed.success ? { ok: true, state: parsed.data } : { ok: false, reason: 'status line state did not fit' }
}

/** `$.command.list()` rows → inventory commands. Rows without a usable name or a known source are dropped (counted). */
export function inventoryCommandsFromEngine(raw: unknown): { commands: InventoryCommandT[]; dropped: number } {
  if (!Array.isArray(raw)) return { commands: [], dropped: 0 }
  const commands: InventoryCommandT[] = []
  let dropped = 0
  for (const row of raw.slice(0, 1000)) {
    const name = isObj(row) ? row.name : undefined
    const source = isObj(row) ? CommandSource.safeParse(row.source) : undefined
    if (!isObj(row) || !CommandName.safeParse(name).success || !source?.success) {
      dropped++
      continue
    }
    const cmd = {
      name: name as string,
      description: typeof row.description === 'string' ? row.description.slice(0, 200) : '',
      source: source.data,
      route: routeFor({ source: source.data, name: name as string }),
      ...(typeof row.plugin === 'string' && row.plugin.length <= 64 ? { plugin: row.plugin } : {}),
    }
    if (commands.length < 400) commands.push(cmd)
    else dropped++
  }
  // A built-in whose name a skill, plugin command or MCP prompt also uses can't be run from the phone: `$.command.run`
  // takes a name only, so which one runs is the engine's choice (review R3, SMOKE S5). Such a row is never run by the mod:
  // it is typed into the session's pane instead, and the app warns first.
  for (const c of commands) if (c.source === 'builtin' && isShadowedBuiltin(commands, c.name)) c.route = 'local_only'
  return { commands, dropped }
}

/** True when `name` is listed as a built-in AND under any other source. */
export function isShadowedBuiltin(commands: readonly { name: string; source: string }[], name: string): boolean {
  return commands.some((c) => c.name === name && c.source !== 'builtin')
}

// ---- command policy (C4.2), keyed on (source, name) ---------------------------------------------------------------

type Grammar = 'none' | 'on_off' | 'model' | 'effort' | 'instructions'

/**
 * The built-ins the mod runs for the phone, with each one's argument grammar. Every other built-in (route `local_only`) is
 * typed into the session's pane by the bridge (`type_command`): it is never refused.
 */
export const BUILTIN_CONTROL_COMMANDS: Readonly<Record<string, Grammar>> = Object.freeze({
  context: 'none',
  usage: 'none',
  recap: 'none',
  mcp: 'none', // no arguments: `/mcp disable <server>` stays at the Mac
  'reload-plugins': 'none', // `--force` refused
  model: 'model', // C4.4: only from the configured list
  effort: 'effort',
  fast: 'on_off',
  compact: 'instructions', // own action: $.session.compact()
  clear: 'none', // own action, in-app confirm
})
/** Built-ins that are their own `session.control` action instead of `action:'command'`. */
export const OWN_ACTION_COMMANDS = ['compact', 'clear'] as const

export const DEFAULT_SESSION_MODELS = ['default', 'opus', 'sonnet', 'haiku'] as const
/** Levels documented for current models; used when the engine does not list them. `auto` clears (C4.4). */
export const DOCUMENTED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export function routeFor(cmd: { source: string; name: string }): CommandRouteT {
  if (cmd.source === 'builtin') return Object.hasOwn(BUILTIN_CONTROL_COMMANDS, cmd.name) ? 'control' : 'local_only'
  if (cmd.source === 'plugin' || cmd.source === 'user' || cmd.source === 'mcp') return 'message'
  return 'local_only'
}

// C0 and C1 controls, line/paragraph separators and bidi overrides: none of them belong in a command argument.
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const BAD_ARG = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/
export function argsWellFormed(args: string | undefined): boolean {
  if (args === undefined) return true
  return typeof args === 'string' && args.length <= MAX_CONTROL_ARGS && !BAD_ARG.test(args)
}

export type PaletteContext = {
  /** Whether the mod is online. False sends every built-in down the typed path. Absent means online (the bridge's re-check). */
  modOnline?: boolean
  inventory: SessionInventoryT | undefined
  /** effectiveModelList(config.session_models, options of the /config model row). */
  allowedModels: readonly string[]
}
type Fail = { ok: false; code: ErrorCodeT; message: string }
export type PalettePlan =
  | { ok: true; kind: 'message'; text: string }
  | { ok: true; kind: 'control'; action: 'compact'; args?: string }
  | { ok: true; kind: 'control'; action: 'clear' }
  | { ok: true; kind: 'control'; action: 'command'; command: string; args?: string }
  | { ok: true; kind: 'control'; action: 'type_command'; command: string; args?: string }
  | Fail

const fail = (code: ErrorCodeT, message: string): Fail => ({ ok: false, code, message })

/**
 * What a picked `/` command becomes (C4.2, C4.3). The app calls it to build the frame; the bridge calls it again (via
 * checkSessionControl) against the CURRENT inventory before queuing anything.
 */
export function planPaletteRun(pick: { source: string; name: string; args: string }, ctx: PaletteContext): PalettePlan {
  if (!argsWellFormed(pick.args)) return fail('args_invalid', 'Arguments must be one line of up to 500 characters.')
  const args = pick.args.trim()
  // With no inventory (a session that has not sent one yet, or a thread's own session, which has no mod) the fixed list of
  // Claude Code's built-ins stands in for it.
  const listed = ctx.inventory
    ? ctx.inventory.commands.find((c) => c.name === pick.name && c.source === pick.source)
    : pick.source === 'builtin' && isFixedBuiltin(pick.name)
  if (!listed)
    return fail(
      'command_changed',
      'That command is no longer in the list. The list updates by itself: pick it again in a moment.',
    )
  const route = routeFor(pick)
  if (route === 'message') return { ok: true, kind: 'message', text: args ? `/${pick.name} ${args}` : `/${pick.name}` }
  if (pick.source !== 'builtin') return fail('command_not_allowed', 'This command can not be run from here.')
  const typed = (): PalettePlan =>
    args
      ? { ok: true, kind: 'control', action: 'type_command', command: pick.name, args }
      : { ok: true, kind: 'control', action: 'type_command', command: pick.name }
  // The mod runs only the names it has a grammar for, and never one a skill or plugin shares (which one runs would be the
  // engine's choice); anything else, or a mod that is offline, is typed into the session's pane.
  if (route !== 'control' || ctx.modOnline === false || isShadowedBuiltin(ctx.inventory?.commands ?? [], pick.name))
    return typed()
  const grammar = BUILTIN_CONTROL_COMMANDS[pick.name] as Grammar
  switch (grammar) {
    case 'none':
      if (args !== '') return typed() // `/mcp disable x`: more than the mod runs, so the session's own prompt gets it
      break
    case 'on_off':
      if (args !== 'on' && args !== 'off') return typed()
      break
    case 'model':
      if (!ModelValue.safeParse(args).success) return fail('args_invalid', 'Pick a model.')
      if (!ctx.allowedModels.includes(args)) return fail('model_not_allowed', 'That model is not in your model list.')
      break
    case 'effort': {
      const levels: readonly string[] = ctx.inventory?.efforts.length ? ctx.inventory.efforts : DOCUMENTED_EFFORTS
      if (args !== 'auto' && !levels.includes(args)) return fail('args_invalid', 'Pick an effort level.')
      break
    }
    case 'instructions':
      break
  }
  if (pick.name === 'compact')
    return args
      ? { ok: true, kind: 'control', action: 'compact', args }
      : { ok: true, kind: 'control', action: 'compact' }
  if (pick.name === 'clear') return { ok: true, kind: 'control', action: 'clear' }
  return args
    ? { ok: true, kind: 'control', action: 'command', command: pick.name, args }
    : { ok: true, kind: 'control', action: 'command', command: pick.name }
}

/** `type_command` is a built-in the bridge types into the session's pane (no mod needed); the mod never receives it. */
export const SessionControlAction = z.enum(['stop', 'compact', 'command', 'clear', 'agent_stop', 'type_command'])
export type SessionControlActionT = z.infer<typeof SessionControlAction>

export type SessionControlCheckInput = {
  action: SessionControlActionT
  ts: string
  turn_id?: string
  command?: string
  /** The source the phone rendered; `action:'command'` is for built-ins only (C4.2: keyed on (source, name)). */
  source?: string
  args?: string
  /** Required for `agent_stop`: the row the phone showed (docs/SUBAGENTS.md). */
  agent_id?: string
}
export type SessionControlCheckContext = {
  now: number
  state: SessionStateT | undefined
  inventory: SessionInventoryT | undefined
  allowedModels: readonly string[]
  /** The last agents snapshot the bridge holds (live mod only). `agent_stop` is refused without it. */
  agents?: AgentsSnapshotT | undefined
  /**
   * True only when the typed line goes to an SDK session (Main's or a thread's own), which has its own guard for a skill.
   * A tmux pane has none, so there a skill, plugin or other listed row is refused. Absent means false.
   */
  typesSkills?: boolean
}

const NEEDS: Record<Exclude<SessionControlActionT, 'type_command'>, SessionCapabilityT> = {
  stop: 'stop',
  compact: 'compact',
  command: 'command',
  clear: 'clear',
  agent_stop: 'agent_stop',
}

/**
 * The bridge's check of a signed `session.control` after osig and dedupe, BEFORE it is queued for the mod (C2.3: "the
 * boundary is the bridge"). Uses only bridge-held data: the last mod-reported state is used to refuse, never to allow
 * something the policy would not.
 */
/** A control is fresh when it was stamped at most 2 minutes ago and not more than the skew ahead. Every control path asks this first. */
export function checkControlFresh(tsIso: string, now: number): { ok: true } | Fail {
  const ts = Date.parse(tsIso)
  if (!Number.isFinite(ts) || now - ts > CONTROL_STALE_MS || ts - now > CONTROL_CLOCK_SKEW_MS)
    return fail('control_stale', 'That tap is more than 2 minutes old. Try again.')
  return { ok: true }
}

export function checkSdkMainTurnControl(
  c: { action: string; ts: string; turn_id?: string | undefined; args?: string | undefined },
  now: number,
  busy: boolean,
  turnId: string | undefined,
): { ok: true } | Fail {
  const fresh = checkControlFresh(c.ts, now)
  if (!fresh.ok) return fresh
  if (c.action !== 'stop' && c.action !== 'compact') return fail('capability_missing', 'Main cannot run this control.')
  if (!argsWellFormed(c.args) || (c.action === 'stop' && c.args !== undefined))
    return fail('args_invalid', 'Stop takes no arguments. Compact accepts one line of instructions.')
  if (c.action === 'stop' && (!busy || !turnId || c.turn_id !== turnId))
    return fail('turn_mismatch', 'Main’s turn changed. Try again from its current session.')
  if (c.action === 'compact' && busy)
    return fail('already_running', 'Wait for Main to finish its turn before compacting.')
  return { ok: true }
}

export function checkSessionControl(c: SessionControlCheckInput, ctx: SessionControlCheckContext): { ok: true } | Fail {
  const fresh = checkControlFresh(c.ts, ctx.now)
  if (!fresh.ok) return fresh
  const s = ctx.state
  if (c.action === 'type_command') return checkTyped(c, ctx)
  if (s?.source !== 'mod') return fail('capability_missing', 'Session controls need the Talos mod.')
  if (s.stopped_at_mac) return fail('stopped_at_mac', 'Stopped at the Mac. Send a message to continue.')
  if (!s.capabilities.includes(NEEDS[c.action])) return fail('capability_missing', 'This Claude Code cannot do that.')
  if (!argsWellFormed(c.args)) return fail('args_invalid', 'Arguments must be one line of up to 500 characters.')
  if ((c.action === 'agent_stop') !== (c.agent_id !== undefined))
    return fail('args_invalid', 'Only an agent stop names an agent.')
  switch (c.action) {
    case 'agent_stop': {
      if (c.args !== undefined) return fail('args_invalid', 'Stopping an agent takes no arguments.')
      const snap = ctx.agents?.session_id === s.session_id && ctx.agents.can_stop ? ctx.agents : undefined
      const row = snap?.rows.find((r) => r.id === c.agent_id)
      if (!row?.stoppable || !isLiveAgentStatus(row.status))
        return fail('agent_not_found', 'That agent already ended. Nothing was stopped.')
      return { ok: true }
    }
    case 'stop':
      if (!s.busy || !s.turn_id || c.turn_id !== s.turn_id)
        return fail('turn_mismatch', 'That turn already ended. Nothing was stopped.')
      return { ok: true }
    case 'compact':
      return { ok: true }
    case 'clear':
      if (c.args !== undefined && c.args.trim() !== '')
        return fail('args_invalid', 'New conversation takes no arguments.')
      return { ok: true }
    case 'command': {
      const name = c.command ?? ''
      if (c.source !== 'builtin') return fail('command_not_allowed', 'Only built-in commands run as controls.')
      if (!Object.hasOwn(BUILTIN_CONTROL_COMMANDS, name) || (OWN_ACTION_COMMANDS as readonly string[]).includes(name))
        return fail('command_not_allowed', 'Run this at the Mac.')
      if ((name === 'model' || name === 'effort') && !s.capabilities.includes(name))
        return fail('capability_missing', 'This Claude Code cannot do that.')
      if (!ctx.inventory) return fail('capability_missing', 'No command list from the session yet.')
      const plan = planPaletteRun({ source: 'builtin', name, args: c.args ?? '' }, ctx)
      if (!plan.ok) return plan
      return plan.kind === 'control' && plan.action === 'command'
        ? { ok: true }
        : fail('command_not_allowed', 'Run this at the Mac.')
    }
  }
}

/**
 * The check of a signed `type_command`: a (name, source) pair the CURRENT inventory lists, args on one line. A built-in keeps
 * its old rules exactly (the list's built-ins, or the fixed set when there is no list). A skill, plugin or other listed row is
 * typed only when the frame's source is that row's own source: a skill claimed as a built-in, or a built-in claimed as a
 * plugin, finds no row and is refused. It needs no mod (the whole point is a session the mod is not in), so it reads no mod
 * state. The bridge's own limit checks (a running session, a turn in progress) follow it.
 */
function checkTyped(c: SessionControlCheckInput, ctx: SessionControlCheckContext): { ok: true } | Fail {
  const source = CommandSource.safeParse(c.source)
  if (!source.success || !c.command) return fail('command_not_allowed', 'That command can not be typed.')
  if (c.turn_id !== undefined || c.agent_id !== undefined) return fail('args_invalid', 'That does not take a turn.')
  const rows = ctx.inventory?.commands.filter((r) => r.name === c.command) ?? []
  // An app that predates typed skills calls every typed row a built-in; the bridge then has no such built-in to type.
  if (source.data === 'builtin' && rows.length > 0 && !rows.some((r) => r.source === 'builtin'))
    return fail('command_not_allowed', 'This app is out of date for this command. Update the app, or reload the page.')
  if (source.data !== 'builtin' && ctx.typesSkills !== true)
    return fail('command_not_allowed', 'Only built-in commands are typed.')
  if (rows.some((r) => r.source === source.data && r.at_mac_only === true))
    return fail('command_not_allowed', 'Run this at the Mac.')
  const plan = planPaletteRun(
    { source: source.data, name: c.command, args: c.args ?? '' },
    { ...ctx, modOnline: false },
  )
  if (!plan.ok) return plan
  if (source.data !== 'builtin')
    return plan.kind === 'message' ? { ok: true } : fail('command_not_allowed', 'That command can not be typed.')
  return plan.kind === 'control' && plan.action === 'type_command'
    ? { ok: true }
    : fail('command_not_allowed', 'Only built-in commands are typed.')
}

/**
 * Claude Code's built-in commands, fixed: what the `/` list shows before a session has sent its own inventory, and what a
 * typed built-in is checked against then (a bridge that restarted, or a thread's own session, which has no mod). The names
 * are the interactive commands' set plus the mod's; the real list always wins when there is one.
 */
export const FIXED_BUILTINS: ReadonlyArray<{ name: string; description: string }> = [
  { name: 'add-dir', description: 'Add a working folder' },
  { name: 'agents', description: 'Manage agents' },
  { name: 'bug', description: 'Report a problem' },
  { name: 'clear', description: 'Start a new conversation' },
  { name: 'compact', description: 'Compact the conversation' },
  { name: 'config', description: 'Open the settings' },
  { name: 'context', description: 'Show context usage' },
  { name: 'cost', description: 'Show cost' },
  { name: 'doctor', description: 'Check the installation' },
  { name: 'effort', description: 'Set effort' },
  { name: 'export', description: 'Export the conversation' },
  { name: 'fast', description: 'Fast mode' },
  { name: 'help', description: 'Show help' },
  { name: 'hooks', description: 'Manage hooks' },
  { name: 'ide', description: 'Connect an editor' },
  { name: 'init', description: 'Write a CLAUDE.md' },
  { name: 'login', description: 'Sign in' },
  { name: 'logout', description: 'Sign out' },
  { name: 'mcp', description: 'Tool servers' },
  { name: 'memory', description: 'Edit memory files' },
  { name: 'model', description: 'Switch model' },
  { name: 'output-style', description: 'Pick an output style' },
  { name: 'permissions', description: 'Manage permissions' },
  { name: 'plugin', description: 'Manage plugins' },
  { name: 'recap', description: 'Recap the conversation' },
  { name: 'release-notes', description: 'Show release notes' },
  { name: 'reload-plugins', description: 'Reload plugins' },
  { name: 'resume', description: 'Resume a conversation' },
  { name: 'rewind', description: 'Rewind the conversation' },
  { name: 'status', description: 'Show status' },
  { name: 'statusline', description: 'Set up the status line' },
  { name: 'terminal-setup', description: 'Set up the terminal' },
  { name: 'theme', description: 'Pick a theme' },
  { name: 'usage', description: 'Show plan usage' },
  { name: 'vim', description: 'Toggle vim keys' },
]
export const isFixedBuiltin = (name: string): boolean => FIXED_BUILTINS.some((c) => c.name === name)
/** The fixed list as inventory rows (route as routeFor says), for a `/` list with no inventory yet. */
export const fixedBuiltinCommands = (): InventoryCommandT[] =>
  FIXED_BUILTINS.map((c) => ({
    ...c,
    source: 'builtin' as const,
    route: routeFor({ source: 'builtin', name: c.name }),
  }))

/**
 * Built-ins that open a menu or a prompt in the terminal, so the answer is not a line of output: the row says to finish
 * there. `/model` and `/effort` are interactive only without an argument.
 */
const INTERACTIVE_BUILTINS = new Set([
  'config',
  'login',
  'logout',
  'permissions',
  'agents',
  'hooks',
  'memory',
  'resume',
  'theme',
  'terminal-setup',
  'ide',
  'add-dir',
  'bug',
  'doctor',
  'help',
  'install-github-app',
  'output-style',
  'plugin',
  'privacy-settings',
  'rewind',
  'status',
  'statusline',
  'vim',
  'export',
  'mcp',
])
export function isInteractiveBuiltin(name: string, args: string): boolean {
  if ((name === 'model' || name === 'effort') && args.trim() === '') return true
  if (name === 'mcp' && args.trim() !== '') return false
  return INTERACTIVE_BUILTINS.has(name)
}

const QUOTED_SPAN = /"[^"]*"|'[^']*'/g
const WHITE_RUN = new RegExp(`(?:${BAD_ARG.source}|\\s)+`, 'g')

/** One line of text: every control character becomes a space and every run of white space becomes one space. */
function flattenLine(text: string): string {
  return text.replace(new RegExp(BAD_ARG.source, 'g'), ' ').replace(/\s+/g, ' ')
}

/**
 * The one line typed into the pane for a built-in: the name, one space, the args, control characters removed. Never a newline.
 * Between arguments a run of white space is one space. Inside a closed pair of quotes, a run made only of plain spaces is
 * kept as typed (#1045); any other white space or control character there, a tab or a newline, still becomes one space.
 * An unclosed quote protects nothing. Nothing is added or quoted for the terminal: only spaces are kept, never anything new.
 */
export function typedCommandLine(name: string, args: string | undefined): string {
  const raw = args ?? ''
  let out = ''
  let at = 0
  for (const m of raw.matchAll(QUOTED_SPAN)) {
    out += flattenLine(raw.slice(at, m.index))
    out += m[0].replace(WHITE_RUN, (run) => (/^ +$/.test(run) ? run : ' '))
    at = m.index + m[0].length
  }
  out += flattenLine(raw.slice(at))
  const clean = out.trim()
  return clean ? `/${name} ${clean}` : `/${name}`
}

// ---- model and effort (C4.4) --------------------------------------------------------------------------------------

/** The short names the engine's own model row lists. Anything else in the picker list is a full model id the owner typed. */
const MODEL_ALIAS = /^(default|best|opusplan|opus|sonnet|haiku|fable)(\[[^\]]*\])?$/

/**
 * The picker list: the configured models. An alias is narrowed to the `/config` model row's options when the engine shows
 * them (that row only ever lists aliases). A model id the owner typed is never narrowed away: the row cannot know about it,
 * and the owner chose it.
 */
export function effectiveModelList(configured: readonly string[], rowOptions: readonly string[] | undefined): string[] {
  return rowOptions === undefined
    ? [...configured]
    : configured.filter((m) => !MODEL_ALIAS.test(m) || rowOptions.includes(m))
}

const CREDIT_MODELS = /^(best|fable)(\[|$)|^claude-fable-/
export function modelSwitchNotes(value: string): { reread: string; default_note: string; credits?: string } {
  return {
    reread: 'Switching re-reads the whole conversation: the next turn is slower and uses more of your limits.',
    default_note: 'Also becomes the default for new sessions.',
    ...(CREDIT_MODELS.test(value)
      ? { credits: 'May use usage credits. The consent prompt appears only at the Mac.' }
      : {}),
  }
}

/** Effort changes keep the cache without asking only on these models (prompt-caching docs); anything else may ask. */
export function effortKeepsCache(modelId: string | undefined): boolean {
  return typeof modelId === 'string' && /^claude-((opus|sonnet|haiku)-5-5|fable-5-1)(?![0-9])/.test(modelId)
}
export const EFFORT_MAY_ASK_NOTE = 'May ask at the Mac'
export const THINKING_NOTE = 'This model always thinks; effort sets how much.'

// ---- the mod link (C2.3) ------------------------------------------------------------------------------------------

export const MOD_TOOLS = ['talos_mod_hello', 'talos_mod_sync'] as const
export const MOD_TOOL_DESCRIPTION = 'Internal to the Talos mod. Never call.'
/**
 * The mod's guard matches every caller's call to a bridge mod tool, whatever the server is named. Throws on a
 * non-string so a guard wrapped in `.catch(() => ({decision:'deny'}))` denies what it cannot read.
 */
export function isModToolName(toolName: string): boolean {
  if (typeof toolName !== 'string') throw new TypeError('tool name is not a string')
  return /^mcp__.+__talos_mod_[A-Za-z0-9_]*$/.test(toolName)
}

export const ModKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const ModHelloResult = z.strictObject({ mod_key: ModKey })

const evt = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.strictObject({ type: z.literal(type), ...shape, at: IsoTs })
export const ModEvent = z.discriminatedUnion('type', [
  evt('turn_start', { turn_id: z.string().max(64) }),
  evt('turn_complete', { turn_id: z.string().max(64), aborted: z.boolean() }),
  // C3.4: the closer supersedes a card only on an exact (tool_name, input_hash) match with exactly one candidate
  evt('prompt_open', {
    tool_name: z.string().max(200),
    input_hash: Sha256Ref,
    tool_use_id: z.string().max(80).optional(),
  }),
  evt('prompt_closed', {
    tool_name: z.string().max(200),
    input_hash: Sha256Ref,
    tool_use_id: z.string().max(80).optional(),
  }),
  evt('compacting', { on: z.boolean() }),
  evt('model_switched', { model: z.string().max(80) }),
  evt('effort_changed', { effort: z.string().max(16) }),
  evt('stopped_at_mac', {}),
  evt('surfaces', { surfaces: z.array(z.string().max(24)).max(8) }),
])
export type ModEventT = z.infer<typeof ModEvent>

/** A control the bridge hands the mod: already osig-checked, deduped and passed checkSessionControl(). */
export const ModControl = z
  .strictObject({
    control_id: Ulid,
    action: SessionControlAction.exclude(['type_command']),
    turn_id: z.string().max(64).optional(),
    command: z.string().max(64).optional(),
    /** Always 'builtin' with a command: the mod refuses a name its `$.command.list()` also shows under another source. */
    source: z.literal('builtin').optional(),
    args: z.string().max(MAX_CONTROL_ARGS).optional(),
    /** One-shot pre-approval for exactly this `/model` switch (C4.4 step 2); the mod burns it on use. */
    model_ticket: z.strictObject({ to_model: ModelValue, expires_at: IsoTs }).optional(),
    /** `agent_stop` only: the task id the mod passes to `TaskStop` (docs/SUBAGENTS.md). */
    agent_id: z.string().min(1).max(80).optional(),
  })
  .superRefine((c, ctx) => {
    if ((c.action === 'agent_stop') !== (c.agent_id !== undefined))
      ctx.addIssue({ code: 'custom', path: ['agent_id'], message: 'agent_stop needs agent_id; other actions none' })
    if (c.action === 'agent_stop' && c.args !== undefined)
      ctx.addIssue({ code: 'custom', path: ['args'], message: 'agent_stop takes no args' })
    if (c.action === 'stop' && !c.turn_id)
      ctx.addIssue({ code: 'custom', path: ['turn_id'], message: 'stop needs turn_id' })
    if (c.action !== 'stop' && c.turn_id !== undefined)
      ctx.addIssue({ code: 'custom', path: ['turn_id'], message: 'only stop takes turn_id' })
    if (c.action === 'command' && !c.command)
      ctx.addIssue({ code: 'custom', path: ['command'], message: 'command needs a command' })
    if ((c.action === 'command') !== (c.source !== undefined))
      ctx.addIssue({ code: 'custom', path: ['source'], message: "command takes source 'builtin'; other actions none" })
    if (c.action !== 'command' && c.command !== undefined)
      ctx.addIssue({ code: 'custom', path: ['command'], message: 'only command takes command' })
    const isModel = c.action === 'command' && c.command === 'model'
    if (isModel && !c.model_ticket)
      ctx.addIssue({ code: 'custom', path: ['model_ticket'], message: 'a model switch needs a ticket' })
    if (!isModel && c.model_ticket)
      ctx.addIssue({ code: 'custom', path: ['model_ticket'], message: 'only a model switch takes a ticket' })
  })
export type ModControlT = z.infer<typeof ModControl>

export const ModControlResult = z.strictObject({
  control_id: Ulid,
  ok: z.boolean(),
  code: ErrorCode.optional(),
  text: z.string().max(4000),
})
export type ModControlResultT = z.infer<typeof ModControlResult>

export const ModSyncRequest = z.strictObject({
  mod_key: ModKey,
  state: SessionState.optional(),
  inventory: SessionInventory.optional(),
  events: z.array(ModEvent).max(200).optional(),
  results: z.array(ModControlResult).max(50).optional(),
  /** docs/SUBAGENTS.md: sent only when it changed since the last sync. May be over the frame cap; the bridge trims. */
  agents: AgentsSnapshot.optional(),
})
export type ModSyncRequestT = z.infer<typeof ModSyncRequest>
export const ModSyncResponse = z.strictObject({ controls: z.array(ModControl).max(20) })
export type ModSyncResponseT = z.infer<typeof ModSyncResponse>

/** The engine's refusal after the user interrupted at the Mac (mods api); the app shows STOPPED_AT_MAC_TEXT. */
export const STOPPED_AT_MAC_REASON = 'the session was stopped and nobody has sent input since'
export const STOPPED_AT_MAC_TEXT = 'Stopped at the Mac. Send a message to continue.'
export function isStoppedAtMacReason(text: string): boolean {
  return typeof text === 'string' && text.includes(STOPPED_AT_MAC_REASON)
}

// ---- Sessions view (C4.6) ------------------------------------------------------------------------------------------

/** https://claude.ai/… only: an agent-supplied link must not become a phishing door. */
export function isClaudeAiUrl(u: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (typeof u !== 'string' || u.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(u)) return false
  try {
    const p = new URL(u)
    return (
      p.protocol === 'https:' && p.hostname === 'claude.ai' && p.port === '' && p.username === '' && p.password === ''
    )
  } catch {
    return false
  }
}

// `thread`: a thread's own worker session (docs/OPTION-C.md 9.4), parked ones included
export const SessionKind = z.enum(['subagent', 'interactive', 'background', 'cloud', 'headless', 'thread'])
export const SessionStatus = z.enum(['pending', 'working', 'blocked', 'done', 'failed', 'stopped', 'killed', 'unknown'])
export const SpawnKind = z.enum(['subagent', 'background', 'cloud'])

export const SessionListItem = z
  .strictObject({
    id: z.string().min(1).max(80),
    kind: SessionKind,
    title: z.string().max(120),
    status: SessionStatus,
    waiting_for: z.string().max(120).optional(),
    thread_id: ThreadId.optional(),
    url: z.string().refine(isClaudeAiUrl).optional(),
    /** "Show output" (`claude logs <id>`) exists for background sessions only. */
    output: z.enum(['available', 'not_available']),
    updated_at: IsoTs,
  })
  .refine((s) => s.output === 'not_available' || s.kind === 'background', {
    path: ['output'],
    message: 'only background sessions have output',
  })
export type SessionListItemT = z.infer<typeof SessionListItem>

/** `session_report` tool input (C4.6). A url that is not https://claude.ai/… is dropped, never shown. */
export const SessionReportInput = z.object({
  kind: z.enum(['cloud', 'scheduled', 'headless', 'background', 'subagent']),
  title: z.string().min(1).max(120),
  url: z
    .string()
    .optional()
    .transform((u) => (u !== undefined && isClaudeAiUrl(u) ? new URL(u).href : undefined)),
  status: z.string().max(40).optional(),
  thread_id: ThreadId,
})
export type SessionReportInputT = z.infer<typeof SessionReportInput>

// ---- threads (C7.2, C7.3, C8.1) -----------------------------------------------------------------------------------

/** The one dismissible line at the top of the thread list. */
export function threadsExplainer(agentName: string): string {
  return `Threads keep topics apart. ${agentName} replies where you ask and files its own updates by topic.`
}
