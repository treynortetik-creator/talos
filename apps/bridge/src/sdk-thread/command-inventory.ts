// Ported from t3code apps/server/src/provider/ClaudeProvider.ts, commit 9abb72871, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// The `/` list of an SDK session (docs: issue 175, "make every slash command work through the SDK"). The SDK's own command list
// (`supportedCommands()`, or the `commands` of a `commands_changed` push) is parsed and deduped the way T3 does it, then shaped as the
// SessionInventory the app already draws its picker from (the tmux mod's list takes the same road). Skills and custom commands are
// in that list; the fixed built-ins the session runs stand ahead of it so the picker keeps its usual rows.
import {
  CommandName,
  FIXED_BUILTINS,
  fixedBuiltinCommands,
  type InventoryCommandT,
  routeFor,
  type SessionInventoryT,
  type SupportedModelT,
  sdkNeverRuns,
} from '@talos-app/protocol'
import { initCommandNames } from './slash.ts'

/** One command as the SDK lists it. `builtin` is the SDK's own mark: Claude Code's own command, absent for a skill, a plugin or an MCP prompt. */
export type SdkSlashCommand = {
  name?: unknown
  description?: unknown
  argumentHint?: unknown
  builtin?: unknown
  /** Other names that run the same command (`/cost` for `/usage`). */
  aliases?: unknown
}

/** One command after parsing: T3's provider slash command, plus the `builtin` mark (kept so the picker can tell a skill from a built-in). */
export type ProviderSlashCommand = {
  name: string
  description?: string
  input?: { hint: string }
  builtin?: true
}

// Older Claude Code CLIs send a plugin's unquoted YAML `argument-hint: [a|b]` as an array,
// despite the SDK typing these fields as strings.
function nonEmptyProbeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const candidate = value.trim()
  return candidate ? candidate : undefined
}

export function parseClaudeInitializationCommands(
  commands: ReadonlyArray<SdkSlashCommand> | undefined,
): ReadonlyArray<ProviderSlashCommand> {
  return dedupeSlashCommands(
    (commands ?? []).flatMap((command) => {
      const name = nonEmptyProbeString(command?.name)
      if (!name) {
        return []
      }

      const description = nonEmptyProbeString(command.description)
      const argumentHint = nonEmptyProbeString(command.argumentHint)

      return [
        {
          name,
          ...(description ? { description } : {}),
          ...(argumentHint ? { input: { hint: argumentHint } } : {}),
          ...(command.builtin === true ? { builtin: true as const } : {}),
        } satisfies ProviderSlashCommand,
      ]
    }),
  )
}

export function dedupeSlashCommands(
  commands: ReadonlyArray<ProviderSlashCommand>,
): ReadonlyArray<ProviderSlashCommand> {
  const commandsByName = new Map<string, ProviderSlashCommand>()

  for (const command of commands) {
    const name = nonEmptyProbeString(command.name)
    if (!name) {
      continue
    }

    const key = name.toLowerCase()
    const existing = commandsByName.get(key)
    if (!existing) {
      commandsByName.set(key, {
        ...command,
        name,
      })
      continue
    }

    commandsByName.set(key, {
      ...existing,
      ...(existing.description ? {} : command.description ? { description: command.description } : {}),
      ...(existing.input?.hint ? {} : command.input?.hint ? { input: { hint: command.input.hint } } : {}),
      // Talos: a name Claude Code itself owns stays a built-in, whichever row came first
      ...(existing.builtin || command.builtin ? { builtin: true as const } : {}),
    })
  }

  return [...commandsByName.values()]
}

/** The most rows a SessionInventory holds. */
const MAX_ROWS = 400

/** Answered by Talos itself through the SDK's own calls (slash.ts), so they work whatever the session lists. */
const TALOS_ANSWERS: ReadonlySet<string> = new Set(['context', 'mcp'])
/** Claude Code keeps a command it took out in its list, marked so in the description; typing it only says it is gone. */
const isRemoved = (c: SdkSlashCommand) =>
  c?.builtin === true && /^\(removed\)/i.test(nonEmptyProbeString(c.description) ?? '')
/** Never typed into an SDK session, in any spelling (slash.ts refuses them), so never listed. */
const REFUSED: ReadonlySet<string> = new Set(['login', 'logout'])

/**
 * The fixed built-ins this session runs. A list that marks its built-ins is the word on it: a name it does not have, as a command or
 * as another name of one, answers "isn't available in this environment". A list that marks none (an init message's names, or no answer)
 * says nothing about them, so the ones an SDK session is known to run stand in. Undefined, no session was asked: all of them.
 */
function runnableBuiltins(raw: ReadonlyArray<SdkSlashCommand> | undefined): ReadonlyArray<{
  name: string
  description: string
}> {
  if (!raw) return FIXED_BUILTINS
  const marked = new Set(
    raw
      .filter((c) => c?.builtin === true && !isRemoved(c))
      .flatMap((c) => [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])])
      .flatMap((n) => nonEmptyProbeString(n)?.toLowerCase() ?? []),
  )
  if (!FIXED_BUILTINS.some((c) => marked.has(c.name))) return fixedBuiltinCommands('sdk')
  return FIXED_BUILTINS.filter((c) => (marked.has(c.name) && !sdkNeverRuns(c.name)) || TALOS_ANSWERS.has(c.name))
}

/**
 * The inventory an SDK session's list makes. The fixed built-ins the session runs come first (so a skill with such a built-in's name
 * never takes its row); then the SDK's own rows. A row the SDK marks `builtin` is a
 * built-in; a name with a colon (`plugin:command`) is a plugin's; any other is a skill or a custom command (`user`). A name that is
 * no valid command name is dropped. The route is `routeFor`'s, never taken from the SDK. `supported` is what the session's Claude Code
 * supports (supported-models.ts); absent, the inventory does not say.
 */
export function inventoryFromSdkCommands(
  raw: ReadonlyArray<SdkSlashCommand> | undefined,
  at: string,
  supported?: SupportedModelT[],
): SessionInventoryT {
  const fixed: ProviderSlashCommand[] = runnableBuiltins(raw).map((c) => ({
    name: c.name,
    description: c.description,
    builtin: true,
  }))
  // the names of an init message carry no marks, so there a name the host owns cannot be told from a skill's: it counts as the host's
  const marks = raw?.some((c) => c?.builtin === true) === true
  const listed = parseClaudeInitializationCommands(raw?.filter((c) => !isRemoved(c)))
  const rows: InventoryCommandT[] = []
  for (const c of dedupeSlashCommands([...fixed, ...listed])) {
    if (!CommandName.safeParse(c.name).success) continue
    if (raw && REFUSED.has(c.name.toLowerCase())) continue
    if (raw && (c.builtin || !marks) && sdkNeverRuns(c.name)) continue
    const colon = c.name.indexOf(':')
    const source = c.builtin ? ('builtin' as const) : colon > 0 ? ('plugin' as const) : ('user' as const)
    const plugin = source === 'plugin' ? c.name.slice(0, colon) : ''
    rows.push({
      name: c.name,
      description: (c.description ?? '').slice(0, 200),
      source,
      route: routeFor({ source, name: c.name }),
      ...(plugin && plugin.length <= 64 ? { plugin } : {}),
    })
    if (rows.length >= MAX_ROWS) break
  }
  return {
    commands: rows,
    models: [],
    efforts: [],
    mcp_servers: [],
    plugins: [],
    ...(supported ? { supported_models: supported } : {}),
    at,
  }
}

/**
 * Host side: the commands an SDK system message gives. A `commands_changed` push (and the start's initialization result) carries the
 * whole list (the SDK says to replace the cached one with a push); an `init` message is answered by asking the session
 * (`supportedCommands()`), else by the names it lists (`slash_commands` and `skills`).
 */
export async function commandsOfMessage(
  q: { supportedCommands?: () => Promise<unknown> },
  msg: { subtype?: unknown; commands?: unknown; slash_commands?: unknown; skills?: unknown },
  within: <T>(p: Promise<T>) => Promise<T>,
): Promise<SdkSlashCommand[]> {
  if (Array.isArray(msg.commands)) return msg.commands
  const live = q.supportedCommands ? await within(q.supportedCommands()).catch(() => null) : null
  if (Array.isArray(live)) return live
  return [...initCommandNames(msg.slash_commands), ...initCommandNames(msg.skills)].map((name) => ({ name }))
}
