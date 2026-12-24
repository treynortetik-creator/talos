// One row per setting in config.json: who may change it, its default, and for the few
// settings the agent may propose, what to call it, what values it takes and how to read it. The lists that used to be kept
// by hand (CONFIG_PATCH_ALLOWLIST, CONFIG_SESSION_STEPUP_FIELDS, AGENT_CONFIG_ALLOWLIST, AGENT_CONFIG_REFUSED, the value
// rules, labels and readers of config_propose, the words the agent is told, the work and memory-browser rules in
// checkConfigPatch and the bridge) are read from this table.
//
// Every row carries a `risk`, required so a row added without one fails `pnpm typecheck`: `low` and `high` (the agent may change
// it: made at once when the owner asked and his settings are not locked, otherwise a card; `high` is how much it matters, marked
// on its card), `mac` (the agent never sets it; refused by name, and only a row with `agent: false` may say so). For a row the agent cannot propose,
// `low`/`high` only say how sensitive it would be. The per-thread operations (create, rename, topic, icon, alerts, own session,
// archive) are not config paths of their own: they are `THREAD_FIELD_RULES` (settings-thread-fields.ts, re-exported here), with their risk.
//
// A setting added to `AgentConfig` with no row here fails `pnpm typecheck`: the table is checked against every config
// path. A setting with no way to change it from a phone or by the agent is Mac only: say so with `phone: false` and
// `agent: false`. A row with `agent: true` and no `agentRule` fails it too.
//
// What stays outside: the shape and the load-time leniency of each field (`AgentConfig` in config.ts). `SettingPath` and each
// row's `default` type are taken from it, so a field added there needs a row here, and `settings-table.test.ts` checks every
// `default` against what the schema really gives.

import { z } from 'zod'
import { ALWAYS_KINDS } from './always-allow.ts'
import {
  type AgentConfigT,
  AUTO_CONTINUE_AT_LIMIT_DEFAULT,
  HHMM,
  isIanaZone,
  MAX_SESSION_MODELS,
  ModelValue,
  PUSH_TEXT_DEFAULT,
} from './config.ts'
import { OS_SANDBOX_TITLE, osSandboxHelpLines } from './dev.ts'
import { IsoTs, ThreadId } from './ids.ts'
import { THREAD_FIELD_RULES, THREAD_FIELDS, THREAD_SETTING_EVENT_FIELDS } from './settings-thread-fields.ts'
import { themeProblems, validateTheme } from './theme.ts'
import { threadSessionsAllowed } from './thread-sessions.ts'
import { NewThread, Plain } from './thread-setup-fields.ts'

// The per-thread rows moved to their own file to keep this one under the size limit; every name is still exported from here.
export * from './settings-thread-fields.ts'

const QuietWindow = z
  .object({ start: HHMM, end: HHMM })
  .strict()
  .refine((w) => w.start !== w.end, 'start and end must differ')
  .nullable()

/** A whole custom theme, checked by the one validator the app and the config file use. Every problem is named in the refusal. */
const ThemeValue = z.unknown().transform((v, ctx) => {
  const problems = themeProblems(v)
  if (problems.length > 0) {
    ctx.addIssue({ code: 'custom', message: `refused, nothing was proposed. ${problems.join('; ')}` })
    return z.NEVER
  }
  return validateTheme(v).ok ? (validateTheme(v) as { theme: unknown }).theme : z.NEVER
})

/** Config sections whose children are settings of their own. Every other top-level field is one setting. */
type Section = 'agent' | 'owner' | 'notifications' | 'work' | 'voice_notes' | 'dev' | 'memory'
/** `version` and `rev` belong to the file, not to the owner. */
type FileField = 'version' | 'rev'

/** Every setting path: a top-level field, or `section.child` for the sections above. */
export type SettingPath =
  | Exclude<keyof AgentConfigT, Section | FileField>
  | { [S in Section]: `${S}.${keyof AgentConfigT[S] & string}` }[Section]

type ValueAt<P extends string> = P extends `${infer S}.${infer K}`
  ? S extends keyof AgentConfigT
    ? K extends keyof AgentConfigT[S]
      ? AgentConfigT[S][K]
      : never
    : never
  : P extends keyof AgentConfigT
    ? AgentConfigT[P]
    : never

type Dotted = `${string}.${string}`

/**
 * Rules that only make sense for one kind of path, so the wrong kind is a type error. `phoneOffOnly` is read for top-level
 * fields only. (No row asks for a passkey step-up: the owner's ruling of 2026-11-14 removed it everywhere but sign-in.)
 */
type PathRules<P extends string> = string extends P
  ? { readonly phoneOffOnly?: string }
  : P extends Dotted
    ? { readonly phoneOffOnly?: undefined }
    : { readonly phoneOffOnly?: string }

/** What the agent needs to propose a setting: its name on a card, the words it is told, and the values it may send. */
export type AgentRule = {
  /** The setting's name on a card: "Agent name: Talos -> Atlas". */
  readonly label: string
  /** The setting in the sentence that tells the agent which settings it may change ("agent name, the owner's name and ..."). */
  readonly phrase: string
  /** The value it takes, in the tool's argument text ("agent.name (1-32 chars)"). */
  readonly hint: string
  /** The value rules: what a proposal, and the card at apply time, may carry. */
  readonly value: z.ZodType<unknown>
  /** What a file without the setting reads as when the owner is shown the old value (`theme` absent is `talos`). */
  readonly whenAbsent?: unknown
  /** One value as a card line reads it; without this, `String(value)`. */
  readonly show?: (v: unknown) => string
  /** Where the value lives when it is not the leaf at the row's path (`dedicated` is the master switch inside an object). */
  readonly read?: (config: AgentConfigT) => unknown
  /** The merge patch for one new value when it is not `{ path: value }` (`dedicated` writes only `enabled`). */
  readonly patch?: (value: unknown) => Record<string, unknown>
  /** What the value rules cannot see: a refusal in words from the config as it is now, or null. Runs at propose and again at apply. */
  readonly check?: (value: unknown, config: AgentConfigT) => string | null
  /** Only on a low row: a value, or the config it lands on, that makes this change high. */
  readonly alsoHigh?: AlsoHigh
}

/** How much a change matters (see the header). */
export const SETTING_RISKS = ['low', 'high', 'mac'] as const
export type SettingRisk = (typeof SETTING_RISKS)[number]

/**
 * A value, or the config it lands on, that makes a `low` row high: a change for which `when` is true is a card even in trust
 * mode. `phrase` is how the agent is told ("setting quiet hours").
 */
export type AlsoHigh = {
  readonly phrase: string
  readonly when: (value: unknown, config: AgentConfigT) => boolean
}

type AgentSide =
  | { readonly agent: true; readonly agentRule: AgentRule; readonly risk: 'low' | 'high' }
  | { readonly agent: false; readonly agentRule?: undefined; readonly risk: SettingRisk }

export type SettingRow<P extends string = string> = PathRules<P> &
  AgentSide & {
    /**
     * The phone, over `config.patch`. `'leaf'`: this setting only (a top-level field is its own leaf). `'section'`: the whole
     * top-level section it sits in is open to the phone, whatever key a patch names inside it. `false`: not from a phone.
     * Every row of a section that has a `'section'` row must be `'section'` too (`settingsTableProblems`).
     */
    readonly phone: 'leaf' | 'section' | false
    /** An agent refusal for this setting says "you can't change this, the owner does it in Settings" instead of "not a setting". */
    readonly refusedByName?: boolean
    /**
     * `false`: the relay keeps this setting for its own use and never sends it to the phones or the web app (not in `ready`, not in
     * a stored or sent `config.sync`). `stripDeviceHidden` is the one function that takes it out.
     */
    readonly devices?: false
    /**
     * The value when the file does not say. `undefined` means absent: an optional setting that is off, or one with no
     * schema default because `talos-app init` writes it (threads, default_thread, timezone).
     */
    readonly default: Readonly<ValueAt<P>> | undefined
  }

/** The shape `defineSettingsTable` demands: exactly one row per setting path, no more and no fewer. */
export type SettingsTableShape = { readonly [P in SettingPath]: SettingRow<P> }

/** Identity, typed so a missing or unknown row is a type error. Tests use it to prove that. */
export function defineSettingsTable<const T extends SettingsTableShape>(
  rows: T & { readonly [K in Exclude<keyof T, SettingPath>]: never },
): T {
  return rows
}

// config.patch still only turns the memory browser off. Since 2026-11-15 (the owner's ask) picking folders in Settings turns it
// on too, but not through here: the owner's signed memory.roots_set does it in the Mac's own handler (frames-memory-roots.ts,
// bridge memory/roots.ts), after checking every folder against its own listing.
const MEMORY_BROWSER_OFF_ONLY = 'the memory browser can only be turned on at your Mac (talos-app memory on)'

const onOff = (v: unknown) => (v === true ? 'on' : v === false ? 'off' : String(v))

/** The model picker's list: the same alias grammar the config file reads. */
const ModelList = z.array(ModelValue).min(1).max(MAX_SESSION_MODELS)

/**
 * Row order is the order the lists derived from it read in, and the agent sees `AGENT_CONFIG_ALLOWLIST` in its tool
 * description, so move a row only on purpose.
 */
export const SETTINGS_TABLE = defineSettingsTable({
  'agent.name': {
    phone: 'section',
    agent: true,
    risk: 'low',
    agentRule: { label: 'Agent name', phrase: 'agent name', hint: '1-32 chars', value: Plain(1, 32) },
    default: 'Talos',
  },
  'owner.display_name': {
    phone: 'section',
    agent: true,
    risk: 'low',
    agentRule: { label: 'Your name', phrase: "the owner's name", hint: '1-40 chars', value: Plain(1, 40) },
    default: 'You',
  },
  // The agent reaches the list through the paths in THREAD_FIELD_RULES (one thread at a time, old and new on the card); this
  // row's rule is the one for a NEW thread (`threads.<new_id>`), and its risk is that of creating one.
  threads: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'New thread',
      phrase: 'threads',
      hint: 'a new thread: {"name":"1-40 chars","topic":"what goes here","icon":"key"}, and optionally "color", "parent" (a thread id), "session" ("dedicated"), "session_opts":{"cwd":"/absolute/folder"}, "model", "effort", "mcp_allow" and "idle_park_min" with the same values as threads.<id>.<field>',
      value: NewThread,
      show: (v) => {
        if (v === null || v === undefined) return 'does not exist'
        // every key it sets, so the card shows what the thread is given: the folder and MCP servers by name
        const t = v as {
          name: string
          topic?: string
          icon?: string
          color?: string
          parent?: string
          session?: string
          session_opts?: { cwd?: string }
          model?: string
          effort?: string
          mcp_allow?: string[]
          idle_park_min?: number
        }
        // a thread on the main session has no session settings of its own to show, unless it names them; one with its own session and
        // none of its own takes them from its parent, or the agent folder and every server
        const own = t.session === 'dedicated'
        const list = t.mcp_allow
          ? t.mcp_allow.length
            ? t.mcp_allow.join(', ')
            : 'none'
          : own
            ? t.parent
              ? `same as ${t.parent}`
              : 'all'
            : ''
        const more = [
          t.icon ? `icon ${t.icon}` : '',
          t.color ? `colour ${t.color}` : '',
          t.parent ? `under ${t.parent}` : '',
          t.session === 'dedicated' ? 'own session' : '',
          t.session_opts?.cwd
            ? `folder: ${t.session_opts.cwd}`
            : own
              ? `folder: ${t.parent ? `same as ${t.parent}` : 'the agent folder'}`
              : '',
          t.model ? `model ${t.model}` : '',
          t.effort ? `effort ${t.effort}` : '',
          t.idle_park_min !== undefined ? `parked after ${t.idle_park_min} min idle` : '',
          list ? `MCP servers: ${list}` : '',
        ].filter(Boolean)
        return `"${t.name}"${t.topic ? ` (${t.topic})` : ''}${more.length ? `, ${more.join(', ')}` : ''}`
      },
    },
    default: undefined,
  },
  default_thread: {
    phone: 'leaf',
    agent: true,
    risk: 'high', // decides where approval cards and security notices land
    agentRule: {
      label: 'Default thread',
      phrase: 'the default thread',
      hint: 'a thread id from list_threads, not archived and not a system thread',
      value: ThreadId,
      check: (v, c) => {
        const t = c.threads.find((x) => x.id === v)
        if (!t)
          return `Unknown thread "${String(v)}". Valid thread ids: ${c.threads
            .filter((x) => !x.archived)
            .map((x) => x.id)
            .join(', ')}`
        if (t.archived || t.kind === 'system')
          return `thread ${t.id} can't be the default thread (archived or a system thread)`
        return null
      },
    },
    default: undefined,
  },
  // The quiet window is read in this zone, so moving the zone moves the window, and a zone moved first would make a later
  // quiet-hours card the owner approves land at other hours (audit 2026-11-10 #5). It rarely changes: always a card.
  timezone: {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Timezone',
      phrase: 'timezone',
      hint: 'an IANA zone like Europe/Paris',
      value: z.string().max(64).refine(isIanaZone, 'a timezone from the list, like Europe/Paris'),
    },
    default: undefined,
  },
  // The relay's quiet window holds every non-system push, approval cards included, so an agent that sets one could keep the
  // owner from hearing about anything. Setting or moving it is high, and its notice is pushed through quiet hours; turning it
  // off stays low.
  quiet_window: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Quiet hours',
      phrase: 'quiet hours',
      hint: '{"start":"22:00","end":"07:00"} or null to turn it off',
      alsoHigh: { phrase: 'setting quiet hours', when: (v) => v != null },
      value: QuietWindow,
      whenAbsent: null,
      show: (v) => {
        const w = v as { start: string; end: string } | null
        return w ? `${w.start} to ${w.end}` : 'off'
      },
    },
    default: null,
  },
  // Turning every notification off is a change the owner must see: high, and its notice is pushed past the switch itself.
  'notifications.master': {
    phone: 'section',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Notifications',
      phrase: 'notifications on or off',
      hint: 'true or false',
      value: z.boolean(),
      show: onOff,
    },
    default: true,
  },
  // Thread names on the lock screen leave the phone, so this is a card too.
  'notifications.show_thread_names': {
    phone: 'section',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Thread names in notifications',
      phrase: 'thread names in notifications',
      hint: '"fixed_only", "all" or "none"',
      value: z.enum(['fixed_only', 'all', 'none']),
      show: (v) => ({ fixed_only: 'fixed threads only', all: 'all threads', none: 'none' })[String(v)] ?? String(v),
    },
    default: 'fixed_only',
  },
  // The first 80 characters of each reply on a lock screen: the owner's switch, not the agent's (it can only be asked for in Settings).
  'notifications.web_message_text': {
    phone: 'section',
    agent: false,
    risk: 'high',
    refusedByName: true,
    default: PUSH_TEXT_DEFAULT,
  },
  // Where the owner's Nyx lives (https only; nyx.ts). The owner's, set in the app's Memory screen; the agent is refused by name.
  // Absent means not connected: there is no default address anywhere.
  'memory.nyx_url': {
    phone: 'leaf',
    agent: false,
    risk: 'high',
    refusedByName: true,
    default: undefined,
  },
  'voice_notes.reply_with_voice': {
    phone: 'section',
    agent: true,
    risk: 'low',
    // 'when_voice' ("when I send a voice note") is archived (docs/archived/voice.md): the config still accepts it and reads it
    // as 'never', but nothing offers it and the agent may not set it.
    agentRule: {
      label: 'Spoken replies',
      phrase: 'spoken replies',
      hint: '"always" or "never"',
      value: z.enum(['always', 'never']),
      show: (v) => ({ always: 'always', never: 'never', when_voice: 'never' })[String(v)] ?? String(v),
    },
    default: 'never',
  },
  'voice_notes.driving_until': {
    phone: 'section',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Driving mode until',
      phrase: 'driving mode',
      hint: 'an ISO time with offset (the bridge clamps it to 12 hours from now) or null to turn it off',
      value: IsoTs.nullable(),
      whenAbsent: null,
      show: (v) => (v === null || v === undefined ? 'off' : String(v)),
    },
    default: null,
  },
  'work.enabled': {
    phone: 'leaf',
    agent: false,
    risk: 'high',
    refusedByName: true,
    default: [],
  },
  // Where work alerts land. The agent may move it when the owner asks (the thread has to exist and not be archived or a system
  // thread, the same ones the app offers); it stays `high` so a card, when one is needed, is marked so. Nothing else under `work`
  // opens to the agent: the on/off list and the keeping rule stay refused by name.
  'work.thread': {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Work alert thread',
      phrase: 'the work alert thread',
      hint: 'a thread id from list_threads, not archived and not a system thread',
      value: ThreadId,
      check: (v, c) => {
        const t = c.threads.find((x) => x.id === v)
        if (!t)
          return `Unknown thread "${String(v)}". Valid thread ids: ${c.threads
            .filter((x) => !x.archived)
            .map((x) => x.id)
            .join(', ')}`
        if (t.archived || (t.kind === 'system' && t.id !== 'inbox'))
          return `thread ${t.id} can't be the work alert thread (archived or a system thread)`
        return null
      },
    },
    default: undefined,
  },
  'work.label': {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: { label: 'Work section name', phrase: 'the work section name', hint: '1-40 chars', value: Plain(1, 40) },
    default: 'Work systems',
  },
  'work.ask_note': {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: { label: 'Work note', phrase: 'the work note', hint: '1-120 chars', value: Plain(1, 120) },
    default: 'Ask your IT team before connecting these.',
  },
  'work.retention': {
    phone: 'leaf',
    agent: false,
    risk: 'high',
    refusedByName: true,
    default: 'passthrough',
  },
  permission_relay: {
    phone: 'leaf',
    agent: false,
    risk: 'mac',
    refusedByName: true,
    default: false,
  },
  session_models: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Model list',
      phrase: 'the model list',
      hint: `1 to ${MAX_SESSION_MODELS} model aliases or ids, like ["default","opus","sonnet","haiku"]`,
      value: ModelList,
      show: (v) => (Array.isArray(v) ? v.join(', ') : String(v)),
    },
    default: ['default', 'opus', 'sonnet', 'haiku'],
  },
  // The phone may only turn it off (a lost phone must not open the memory); the agent turns it either way when the owner asks.
  memory_browser: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Memory browser',
      phrase: 'the memory browser',
      hint: 'true or false',
      value: z.boolean(),
      show: onOff,
    },
    phoneOffOnly: MEMORY_BROWSER_OFF_ONLY,
    default: true,
  },
  // How long downloaded attachments stay on this computer. The app asks before it shortens the time, and the bridge waits an hour
  // after a change before it removes anything, whoever made it.
  media_keep_days: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Keep attachments',
      phrase: 'how long attachments are kept',
      hint: '1-3650 days, or null to keep them for good',
      value: z.number().int().min(1).max(3650).nullable(),
      // the file says null for "for good"; read as null so a card's old value matches what is there
      whenAbsent: null,
      show: (v) => (v === null || v === undefined ? 'for good' : `${String(v)} days`),
    },
    default: null,
  },
  // "Lock Talos settings": the agent may turn it ON when asked (true is the only value it may propose); only the owner turns it
  // off, from the app or at the computer. On, the agent changes nothing itself (config-propose/service.ts).
  // "Always allow" (always-allow.ts): the owner's, from a card's third button or Settings (a signed tap). Through the agent, ADDING
  // a kind is always a one-tap card "Always allow <kind>" (a standing grant to approve, send or pay as him: never from the two-hour window,
  // Pantheon 2026-11-14); REMOVING one is made at once when he asks. The agent names kinds; the bridge writes the entries.
  always_allow: {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Always allowed',
      phrase: 'which kinds of approvals are always allowed',
      hint: `a list of kinds from ${ALWAYS_KINDS.join(', ')}; [] for none`,
      value: z.array(z.enum(ALWAYS_KINDS)).max(ALWAYS_KINDS.length),
      read: (c) => (c.always_allow ?? []).map((e) => e.kind),
      patch: (v) => ({ always_allow: [...new Set(v as string[])].map((kind) => ({ kind, destination: null })) }),
      show: (v) => (Array.isArray(v) && v.length ? v.join(', ') : 'none'),
    },
    default: [],
  },
  // Library pins (library-pins.ts): the owner's own list, pinned from a chat card. The agent reads it (`library_pinned`) and has no
  // rule to write it, so a proposal for it is refused by name.
  library_pins: {
    phone: 'leaf',
    agent: false,
    risk: 'low',
    refusedByName: true,
    default: [],
  },
  // Snoozed threads and cards (snoozed.ts): the owner's own taps on Home. The agent has no rule to write it, so it cannot hide what
  // waits on the owner: a proposal for it is refused by name.
  snoozed: {
    phone: 'leaf',
    agent: false,
    risk: 'low',
    refusedByName: true,
    default: undefined,
  },
  // "Always allow" for Claude Code tool rules (always-allow-tools.ts): the owner's only. The bridge stores a rule from his signed tap on a
  // permission card; Settings > Always allowed removes one (a signed patch of the whole list). The agent has no rule here, so a
  // proposal for it is refused by name; it is also a CONFIG_TRUST_KEYS key, so no config card can ever carry it.
  always_allow_tools: {
    phone: 'leaf',
    agent: false,
    risk: 'high',
    refusedByName: true,
    default: undefined,
  },
  // Developer: the thread fence (dev.ts DEV_ROWS; owner ruling 2026-11-15). The owner turns it off or on in Settings → Developer
  // (a signed tap), or asks the agent: off is made at once only when he asked in his own words and the lock is off (otherwise a
  // card); a thread's own session can never name it (it may only change its own thread). Takes effect at each session's next start.
  'dev.thread_fence': {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Thread fence',
      phrase: 'the thread fence (developer)',
      hint: 'true (on: thread sessions cannot read the Talos home) or false (off: they can, from their next start)',
      value: z.boolean(),
      show: onOff,
    },
    default: true,
  },
  // Developer: the notes lookup for thread sessions (dev.ts DEV_ROWS). Turning it off opens nothing, so it is a low-risk change the
  // agent makes when asked, like the memory browser's switch.
  'dev.note_lookup': {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Notes that may matter',
      phrase: 'the notes lookup for thread sessions (developer)',
      hint: 'true (on: thread sessions are pointed at notes a message names) or false (off: no pointers)',
      value: z.boolean(),
      show: onOff,
    },
    default: true,
  },
  // The opt-in OS sandbox ("Extra lock on protected files"): Main and thread sessions start inside Claude Code's sandbox, so the files
  // that guard the Talos home are unwritable at the kernel. Turning it off weakens a guard, so a high row, like the thread fence;
  // takes effect at each session's next start. Absent reads as off.
  os_sandbox: {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: OS_SANDBOX_TITLE,
      phrase: 'the extra lock on protected files (OS sandbox)',
      hint: `${osSandboxHelpLines().join(' ')}. true (on: sessions start in an OS sandbox from their next start, and agents cannot edit their own instruction files such as CLAUDE.md) or false (off)`,
      value: z.boolean(),
      show: onOff,
      read: (c) => c.os_sandbox === true,
    },
    default: undefined,
  },
  // Claude Code's own wait-then-continue at a usage limit (config.ts auto_continue_at_limit). Claude Code only ever waits for the
  // reset there, never usage credits, an upgrade or a plan change, so this is an ordinary setting: the agent changes it when asked.
  // Takes effect at each thread session's next start.
  auto_continue_at_limit: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Continue at the usage limit',
      phrase: 'continuing at the usage limit',
      hint: 'true (on: when a thread session hits a usage limit, Claude Code waits for the reset and goes on by itself, from its next start) or false (off: it stops at the limit)',
      value: z.boolean(),
      show: onOff,
    },
    default: AUTO_CONTINUE_AT_LIMIT_DEFAULT,
  },
  settings_lock: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Lock Talos settings',
      phrase: 'the settings lock (on only)',
      hint: 'true; only the owner turns it off',
      value: z.literal(true),
      show: onOff,
    },
    default: false,
  },
  // The master switch for a thread's own session. The path is `dedicated`, the value a boolean: only `enabled` is written, so
  // the limits (`max_live`, the governor) stay. Turning it on lets threads start sessions that use the owner's plan: a card every time.
  dedicated: {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Thread sessions',
      phrase: 'thread sessions',
      hint: 'true to let threads have their own sessions, false to turn them all off',
      value: z.boolean(),
      show: onOff,
      // as the owner sees it (on until written off): the agent and Settings agree
      read: (c) => threadSessionsAllowed(c),
      patch: (v) => ({ dedicated: { enabled: v } }),
    },
    default: undefined,
  },
  // The applied theme: a stock id picked in Settings, or a custom theme the agent proposed and the owner approved on a card
  // (null over the patch = back to talos). Asked for, it is applied at once (applying it is the preview) and the undo names
  // "reset the theme"; not asked for, its card shows him a preview first.
  theme: {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Colour theme',
      phrase: 'the app theme',
      hint: 'a whole custom theme object, see the talos-theme skill: only the allowed tokens, typed values and readable contrast; applied at once when the owner asked for it, else a card with a preview',
      value: ThemeValue,
      whenAbsent: 'talos',
      show: (v) => (typeof v === 'string' ? v : `custom "${(v as { name?: string } | null)?.name ?? '?'}"`),
    },
    default: undefined,
  },
  // Absent in older files: the CLI stays the default.
  // The four switches that live in the Mac app's desktop.json (DESKTOP_JSON_KEYS). The bridge does not write them to config.json:
  // it hands the new value to the Mac app (docs/desktop-settings-handoff.md), and refuses it on a computer without that app. The
  // current value is not in config.json, so the rows have no `read`/`whenAbsent` and a proposal is never "already that value".
  sdk_default: {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'New threads use the SDK runtime',
      phrase: 'whether new threads use the SDK runtime',
      hint: 'true or false; the Mac app applies it',
      value: z.boolean(),
    },
    default: undefined,
  },
  auto_update: {
    phone: 'leaf',
    agent: true,
    risk: 'high',
    agentRule: {
      label: 'Update the Mac app by itself',
      phrase: 'whether the Mac app updates itself',
      hint: 'true or false; the Mac app applies it',
      value: z.boolean(),
    },
    default: undefined,
  },
  unstick_main: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Unstick Main by itself',
      phrase: 'whether the Mac app unsticks Main',
      hint: 'true or false; the Mac app applies it',
      value: z.boolean(),
    },
    default: undefined,
  },
  keep_awake_on_ac: {
    phone: 'leaf',
    agent: true,
    risk: 'low',
    agentRule: {
      label: 'Keep the Mac awake on power',
      phrase: 'whether the Mac stays awake on power',
      hint: 'true or false; the Mac app applies it',
      value: z.boolean(),
    },
    default: undefined,
  },
  // The owner, not the agent: a signed tap in the app turns it on or off (no passkey since 2026-11-14), and
  // `talos-app trust on|off` still works at the computer. A proposal from the agent is refused by name.
  trust_mode: {
    phone: 'leaf',
    agent: false,
    risk: 'mac',
    refusedByName: true,
    default: undefined,
  },
  // Where the relay announces a new bug report. Off when absent. The owner's: set at the computer or in the app's Settings (a
  // signed tap; no passkey since 2026-11-14), and never by the agent (refused by name).
  // `devices: false`: the URL may carry a token, so the relay uses it and never hands it back to a phone or the web app; they
  // see `bug_webhook_host` instead. The relay checks the address before it takes the patch (bug-reports.ts checkWebhookUrl).
  bug_webhook_url: {
    phone: 'leaf',
    agent: false,
    risk: 'mac',
    refusedByName: true,
    devices: false,
    default: undefined,
  },
  // Derived by the relay for devices: the host of `bug_webhook_url`. Nobody sets it.
  bug_webhook_host: {
    phone: false,
    agent: false,
    risk: 'mac',
    default: undefined,
  },
  // Slack bot connections that can reply (#1812): the status the running bridge writes for the page. Nobody sets it: not a phone, not the
  // app, not the owner's patch, not the agent (refused by name). Devices read it: the page shows the row only when the key is there.
  slack_reply: {
    phone: false,
    agent: false,
    risk: 'mac',
    refusedByName: true,
    default: undefined,
  },
  // "Let my agent reply in Slack without asking" (#1812): per connection, off by default. The owner's signed patch from the connection page
  // sets it; the agent is refused by name and it is a trust key, so no card or peer can turn it on. It lets a reply go out as the bot
  // with no card, so it is high.
  slack_auto_reply: {
    phone: 'leaf',
    agent: false,
    risk: 'high',
    refusedByName: true,
    default: undefined,
  },
  // Linked agents: the owner's other installs (peer.ts). Set at the computer only (never from a phone, never by the agent). `devices:
  // false`: each URL may carry a token, so the relay uses it and never hands it back. No stand-in is sent: devices need no names yet.
  peers: {
    phone: false,
    agent: false,
    risk: 'mac',
    refusedByName: true,
    devices: false,
    default: [],
  },
  // The ids of deleted threads (patches.ts withDeletedThreads): the Mac writes it itself when a signed patch deletes an archived
  // thread, and no thread is made under one again. Not a setting: a patch naming it is refused, and the agent has no row. Devices do
  // read it (ids are no secret): an app picks a new thread's id away from these.
  deleted_threads: {
    phone: false,
    agent: false,
    risk: 'mac',
    refusedByName: true,
    default: undefined,
  },
} as const)

/**
 * The webhook's host as devices may see it: a label that could be the receiver's secret (16 characters or more, or 6 digits or
 * more, as in `eo1a2b3c4d5e6f7.m.pipedream.net`) is shown as `…`, so "hooks.example.com" stays readable and a token does not.
 */
export function shownWebhookHost(hostname: string): string {
  const labels = hostname.split('.').map((l) => (l.length >= 16 || (l.match(/\d/g)?.length ?? 0) >= 6 ? '…' : l))
  return labels.filter((l, i) => !(l === '…' && labels[i - 1] === '…')).join('.')
}

/** Settings paths the relay keeps to itself (`devices: false` rows). */
const DEVICE_HIDDEN: readonly string[] = Object.entries(SETTINGS_TABLE as Record<string, { devices?: false }>)
  .filter(([, r]) => r.devices === false)
  .map(([p]) => p)

/**
 * The config as phones and the web app may see it: a copy without the settings marked `devices: false`. The relay calls this where
 * it builds `ready` and where it stores and sends `config.sync`; its own copy (`agentConfig()`) keeps the full value.
 */
export function stripDeviceHidden<T extends object>(config: T): T {
  if (DEVICE_HIDDEN.length === 0) return config
  const out = { ...config } as Record<string, unknown>
  // the bug webhook's host, never its URL (whose path may be the token): "reports go to hooks.example.com"
  delete out.bug_webhook_host
  const hook = out.bug_webhook_url
  if (typeof hook === 'string')
    try {
      out.bug_webhook_host = shownWebhookHost(new URL(hook).hostname)
    } catch {
      // not a URL: shown as off
    }
  for (const path of DEVICE_HIDDEN) {
    const [top, sub] = path.split('.') as [string, string | undefined]
    if (sub === undefined) delete out[top]
    else if (typeof out[top] === 'object' && out[top] !== null) {
      const section = { ...(out[top] as Record<string, unknown>) }
      delete section[sub]
      out[top] = section
    }
  }
  return out as T
}

type Table = typeof SETTINGS_TABLE
type PathsWhere<K extends keyof SettingRow, V> = {
  [P in keyof Table]: Table[P][K & keyof Table[P]] extends V ? P : never
}[keyof Table]

/** The settings the agent may propose. */
export type AgentSettingPath = PathsWhere<'agent', true>

const rows = Object.entries(SETTINGS_TABLE) as Array<[SettingPath, SettingRow]>
const topOf = (path: string) => path.split('.')[0] as string
const unique = <T>(xs: T[]): T[] => [...new Set(xs)]

/** The keys of the Mac app's desktop.json that a phone or the agent may set. The bridge hands them over; it never stores them. */
export const DESKTOP_JSON_KEYS = ['sdk_default', 'auto_update', 'unstick_main', 'keep_awake_on_ac'] as const
export type DesktopJsonKey = (typeof DESKTOP_JSON_KEYS)[number]
export const isDesktopJsonKey = (k: string): k is DesktopJsonKey => (DESKTOP_JSON_KEYS as readonly string[]).includes(k)

/** What `config.patch` accepts: a whole section (`agent`) or one leaf (`work.thread`). */
export const PHONE_PATCH_ENTRIES: readonly string[] = unique(
  rows.flatMap(([path, r]) => (r.phone === 'section' ? [topOf(path)] : r.phone === 'leaf' ? [path] : [])),
)

/**
 * Options inside `threads[].session_opts`. The rows above are config paths; `threads` is one leaf there, so a per-thread
 * option gets its row here, in the same file. `phone: false` and `agent: false` mean the owner sets it on the Mac only
 * (by hand in config.json): `threadOptsIssue` refuses any `config.patch`, phone, app or agent card, that turns it on, while
 * turning it off or sending the saved value back (Settings does, on any other edit) is fine. `risk: 'mac'` is the same word the
 * rows above use for a setting the agent never sets: an option that opens something a thread session is fenced from is the owner's, at the Mac.
 */
export const SUPERVISOR_SETTING_ROWS = {
  'main.runtime': { phone: false, agent: false, risk: 'mac', default: 'cli' },
} as const

export const THREAD_SESSION_OPT_ROWS = {
  /** The thread's own session may run `talos-app errors list` and `errors show`, and nothing else (apps/bridge worker/cli-refusal.ts). */
  ops_read: { phone: false, agent: false, risk: 'mac', default: false },
  /** The thread is the fleet lead: it may call `fleet_send` over fleet links, and fleet messages land in it (apps/bridge peer/fleet.ts). */
  fleet_lead: { phone: false, agent: false, risk: 'mac', default: false },
} as const satisfies Record<string, { phone: false; agent: false; risk: 'high' | 'mac'; default: boolean }>

/**
 * Registry view: the per-thread options that open something a session is fenced from (`high` or `mac`), as setting paths (`threads.session_opts.<key>`). A risk table or app-control check reads these with the views derived from `SETTINGS_TABLE`.
 */
export const HIGH_RISK_SETTING_PATHS: readonly string[] = [
  ...Object.entries(THREAD_SESSION_OPT_ROWS)
    .filter(([, r]) => (['high', 'mac'] as readonly string[]).includes(r.risk))
    .map(([k]) => `threads.session_opts.${k}`),
  // a config setting that lets something go out with no card (#1812)
  'slack_auto_reply',
]

type ThreadsLike = { threads?: unknown }
const listOf = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : [])
const optsOf = (t: unknown): Record<string, unknown> => {
  const o = (t as { session_opts?: unknown } | null)?.session_opts
  return typeof o === 'object' && o !== null ? (o as Record<string, unknown>) : {}
}

/** The reason a patch may not be written when `next` turns on a Mac-only thread option that `current` did not have on, else null. */
export function threadOptsIssue(current: ThreadsLike, next: ThreadsLike): string | null {
  const before = new Map<string, unknown>()
  for (const t of listOf(current.threads)) before.set(String((t as { id?: unknown })?.id), t)
  for (const t of listOf(next.threads)) {
    const id = String((t as { id?: unknown })?.id)
    for (const key of Object.keys(THREAD_SESSION_OPT_ROWS)) {
      if (optsOf(t)[key] === true && optsOf(before.get(id))[key] !== true)
        return `thread "${id}": ${key} can only be turned on by the owner at the Mac (config.json)`
    }
  }
  return null
}

/** The agent's settings, in table order. */
export const AGENT_SETTING_PATHS = rows.filter(([, r]) => r.agent).map(([p]) => p) as unknown as readonly [
  AgentSettingPath,
  ...AgentSettingPath[],
]

/**
 * Names an agent refusal calls out. A setting inside a section (`voice_notes.driving_until`, `memory.nyx_url`) is named by the full
 * path; any other is named by its top-level field. The per-thread Mac-only options (`HIGH_RISK_SETTING_PATHS`, today
 * `threads.session_opts.ops_read`) are named by their full path.
 */
export const AGENT_REFUSED_NAMES: readonly string[] = unique([
  ...rows
    .filter(([, r]) => r.refusedByName)
    .map(([path]) =>
      path.includes('.') || rows.some(([p, r]) => r.agent && topOf(p) === topOf(path)) ? path : topOf(path),
    ),
  ...HIGH_RISK_SETTING_PATHS,
  ...Object.keys(SUPERVISOR_SETTING_ROWS),
])

/** The refusal for a phone patch that sets `memory_browser`-style settings the wrong way round, or null. */
export function phoneValueIssue(patch: Record<string, unknown>): string | null {
  for (const [path, r] of rows) {
    if (!r.phoneOffOnly || path.includes('.')) continue
    if (path in patch && patch[path] !== false) return r.phoneOffOnly
  }
  return null
}

/**
 * What is wrong with a table, in words; empty when it is sound. Each line names a row whose rule the derived lists would
 * ignore. The types catch most of these; this catches the rest, and a test runs it on `SETTINGS_TABLE`.
 */
export function settingsTableProblems(table: Readonly<Record<string, SettingRow>>): string[] {
  const out: string[] = []
  const entries = Object.entries(table)
  const sectionsOpen = new Set(entries.filter(([, r]) => r.phone === 'section').map(([p]) => topOf(p)))
  for (const [path, r] of entries) {
    const dotted = path.includes('.')
    if (!(SETTING_RISKS as readonly string[]).includes(r.risk)) out.push(`${path}: risk must be low, high or mac`)
    if (r.agent && (r.risk as string) === 'mac')
      out.push(`${path}: a mac row is never proposed by the agent, so it cannot be agent: true`)
    if (sectionsOpen.has(topOf(path)) && r.phone !== 'section')
      out.push(`${path}: its section is open to the phone as a whole, so this row must be phone: 'section'`)
    if (r.phoneOffOnly !== undefined && dotted) out.push(`${path}: phoneOffOnly is only read on top-level rows`)
  }
  return out
}

/** The agent's rule for each setting it may propose. A record over `AgentSettingPath`, so a missing rule cannot be written. */
export const AGENT_RULES = Object.fromEntries(
  rows.filter(([, r]) => r.agent).map(([p, r]) => [p, r.agentRule]),
) as unknown as Readonly<Record<AgentSettingPath, AgentRule>>

/**
 * The value now in `config` at a setting path (`a.b` reads `config.a.b`), or the row's `whenAbsent` when the file has none. A
 * setting with neither is null, never undefined: a card's payload goes through JSON, which drops an undefined `old`.
 */
export function readSettingValue(config: AgentConfigT, path: AgentSettingPath): unknown {
  const read = AGENT_RULES[path].read
  if (read) return read(config) ?? null
  const [top, sub] = path.split('.') as [keyof AgentConfigT, string | undefined]
  const section = config[top] as unknown
  const v = sub === undefined ? section : (section as Record<string, unknown> | undefined)?.[sub]
  return v ?? AGENT_RULES[path].whenAbsent ?? null
}

/** The settings the agent may change, as a sentence part: "agent name, the owner's name and the app theme". */
export const AGENT_SETTINGS_PHRASE: string = (() => {
  const p = AGENT_SETTING_PATHS.map((x) => AGENT_RULES[x].phrase)
  return p.length < 2 ? p.join('') : `${p.slice(0, -1).join(', ')} and ${p[p.length - 1]}`
})()

/** The paths a proposal may name, with the value each takes: the agent rows, and for threads the per-thread forms. */
const PATH_FORMS: Array<{ form: string; hint: string }> = AGENT_SETTING_PATHS.flatMap((p) =>
  p === 'threads'
    ? [
        { form: 'threads.<new_id>', hint: AGENT_RULES.threads.hint },
        ...THREAD_FIELDS.map((f) => ({ form: `threads.<id>.${f}`, hint: THREAD_FIELD_RULES[f].rule.hint })),
      ]
    : [{ form: p, hint: AGENT_RULES[p].hint }],
)

/** The value rules in the tool's argument text: "agent.name (1-32 chars), owner.display_name (1-40 chars), ...". */
export const AGENT_VALUE_HINTS: string = PATH_FORMS.map((f) => `${f.form} (${f.hint})`).join(', ')

/** The paths a proposal may name, as the tool lists them. */
export const AGENT_PATH_FORMS: readonly string[] = PATH_FORMS.map((f) => f.form)

/**
 * The words of every high agent row and thread field (what matters most; kept for the docs and tests),
 * for the tool's description. Built from the risk column, so a row that turns high shows up here without anyone editing text.
 */
export const AGENT_ALWAYS_CARD_PHRASE: string = (() => {
  const words = unique([
    ...AGENT_SETTING_PATHS.filter((p) => p !== 'threads' && SETTINGS_TABLE[p].risk === 'high').map(
      (p) => AGENT_RULES[p].phrase,
    ),
    ...AGENT_SETTING_PATHS.flatMap((p) => AGENT_RULES[p].alsoHigh?.phrase ?? []),
    ...THREAD_FIELDS.filter((f) => THREAD_FIELD_RULES[f].risk === 'high').map((f) => THREAD_FIELD_RULES[f].rule.phrase),
    ...THREAD_FIELDS.flatMap((f) => THREAD_FIELD_RULES[f].alsoHigh?.phrase ?? []),
  ])
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
})()

/**
 * The setting names an event may carry (`setting.changed`): every table path but the thread list, plus `threads.<field>` for the
 * per-thread fields that have no event of their own (a name is `thread.renamed`, archiving is `thread.archived`). Names, never values.
 */
export const SETTING_EVENT_KEYS = [
  ...(Object.keys(SETTINGS_TABLE) as SettingPath[]).filter((p) => p !== 'threads'),
  ...THREAD_SETTING_EVENT_FIELDS.map((f) => `threads.${f}`),
] as unknown as readonly [string, ...string[]]
