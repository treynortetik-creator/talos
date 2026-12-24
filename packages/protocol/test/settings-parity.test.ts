// gate-reads: packages/protocol/test/golden/settings-before.json
// Field-by-field parity for every setting in config.json. `golden/settings-before.json` was captured from the code on
// origin/main (43e9a58d), before the settings table grew its schema, label and reader columns. This test runs the same
// questions against the code as it is now and demands the same answers, word for word: the default, whether the phone
// and the agent may write the field, the step-up it needs, the values each path accepts or refuses (wrong types and
// unknown fields included), and what loading the file does with a missing, garbled or unknown field.
// Changed on purpose (2026-11-19, thread sessions allowed by default): the agent reads `dedicated` as the owner sees it, on until
// written off (threadSessionsAllowed), so its default reads true and turning it off, not on, is the change it can propose.
// Changed on purpose (2026-11-19, voice input archived: docs/archived/voice.md): agent.voice and agent.voice_persona have no row any more
// (the config still accepts and ignores them), and voice_notes.reply_with_voice is 'always' or 'never' for the agent, default 'never'.
// Changed on purpose (2026-11-25, browser notification message text): notifications.web_message_text is a phone-only row the agent
// is refused by name (the lock-screen preview is the owner's switch).
// Changed on purpose (2026-11-22, the owner asked for it): the agent may set work.thread (where work alerts land) when he asks; every other work row is as it was.
// Changed on purpose (2026-11-26, Nyx): memory.nyx_url is a phone leaf the agent is refused by name (the address of the owner's Nyx is the
// owner's); the config gained a `memory` section, with no default address.
// Changed on purpose (2026-11-29, Always allow on tool rules): always_allow_tools is a phone leaf the agent is refused by name; the
// config gained an optional list, absent by default.
// Changed on purpose (2026-12-05, #247): sdk_default, auto_update, unstick_main and keep_awake_on_ac are phone leaves the agent may propose
// (true or false); the bridge hands them to the Mac app. The golden's agent words list them, and the config gained three optional booleans.
// Changed on purpose (2026-12-17, #1812): slack_reply is the status the running bridge writes for Slack bot connections; nobody sets it, so
// the agent is refused it by name, and the config gained an optional object, absent by default.
// Changed on purpose (2026-12-17, #1812 part 2b): slack_auto_reply is a phone leaf the agent is refused by name (the owner's switch to let a
// reply go out as the bot with no card); the config gained an optional object, absent by default.
// Changed on purpose (2026-12-22, #2233): a setting with no value yet reads as null, not undefined (JSON drops undefined from a card's payload,
// so its card could never be applied), and a card line says "not set".
// Changed on purpose (2026-12-23, #563): snoozed is a phone leaf the agent is refused by name (what the owner snoozed on Home); the config
// gained an optional object, absent by default.
// Refresh the file only on purpose: WRITE_GOLDEN=1 vitest run packages/protocol/test/settings-parity.test.ts
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AGENT_CONFIG_ALLOWLIST,
  AGENT_CONFIG_REFUSED,
  AgentConfig,
  type AgentConfigPath,
  agentConfigPatch,
  checkConfigPatch,
  describeChange,
  readConfigPath,
  resolveConfigChanges,
  validateAgentConfig,
  verifyConfigPayload,
} from '../src/index.ts'

const GOLDEN = join(import.meta.dirname, 'golden/settings-before.json')

/** One valid value per setting, and the unknown names a newer or hostile peer might send. Written by hand. */
const VALID: Record<string, unknown> = {
  version: 1,
  rev: 1,
  'agent.name': 'Atlas',
  'owner.display_name': 'Alex Example',
  threads: defaultConfig.threads,
  default_thread: 'general',
  timezone: 'Europe/Paris',
  quiet_window: { start: '22:00', end: '07:00' },
  'notifications.master': false,
  'notifications.show_thread_names': 'all',
  'voice_notes.reply_with_voice': 'always',
  'voice_notes.driving_until': '2026-11-06T10:00:00.000Z',
  'work.enabled': ['gmail'],
  'work.thread': 'general',
  'work.label': 'Work',
  'work.ask_note': 'Ask first.',
  'work.retention': 'buffer',
  permission_relay: true,
  session_models: ['default', 'opus'],
  memory_browser: false,
  dedicated: { enabled: true },
  theme: 'paper',
  trust_mode: true,
}
const UNKNOWN = ['mirror', 'surprise', 'agent.future_key', 'work.surprise', 'notifications.future', 'constructor.x']
const GARBAGE: unknown[] = [
  5,
  'x',
  true,
  false,
  null,
  [],
  {},
  'a'.repeat(5000),
  'Not/AZone',
  { start: '25:00', end: '07:00' },
]
const SECTIONS = ['agent', 'owner', 'notifications', 'work', 'voice_notes']

const patchFor = (path: string, value: unknown): Record<string, unknown> => {
  const [top, sub] = path.split('.')
  return sub === undefined ? { [top as string]: value } : { [top as string]: { [sub]: value } }
}
const base = () => structuredClone(defaultConfig) as Record<string, unknown>
const setAt = (cfg: Record<string, unknown>, path: string, value: unknown) => {
  const [top, sub] = path.split('.')
  if (sub === undefined) cfg[top as string] = value
  else (cfg[top as string] as Record<string, unknown>)[sub] = value
  return cfg
}
const delAt = (cfg: Record<string, unknown>, path: string) => {
  const [top, sub] = path.split('.')
  if (sub === undefined) delete cfg[top as string]
  else delete (cfg[top as string] as Record<string, unknown>)[sub]
  return cfg
}
const readAt = (cfg: unknown, path: string) => {
  const [top, sub] = path.split('.')
  const t = (cfg as Record<string, unknown>)[top as string]
  return sub === undefined ? t : (t as Record<string, unknown> | undefined)?.[sub]
}

/** What loading does with this file: the parsed value at `path`, or the first complaint. */
function load(cfg: Record<string, unknown>, path: string) {
  const r = AgentConfig.safeParse(cfg)
  if (!r.success) return { loads: false, at: r.error.issues[0]?.path.join('.') ?? '' }
  const issues = validateAgentConfig(r.data)
  if (issues.length) return { loads: false, structure: issues[0] }
  return { loads: true, value: readAt(r.data, path) ?? '__absent__' }
}

const current = AgentConfig.parse(defaultConfig)
const allPaths = [...Object.keys(VALID), ...UNKNOWN]
const values = (path: string): unknown[] => (path in VALID ? [VALID[path], ...GARBAGE] : [1, 'x', null])

function probe() {
  const out: Record<string, unknown> = {}
  // default: what a file that leaves the field out parses to (sections are given as empty objects, as an older file has them)
  const minimal = {
    version: 1,
    rev: 0,
    agent: {},
    owner: {},
    threads: defaultConfig.threads,
    default_thread: 'general',
    timezone: 'UTC',
    notifications: {},
    work: {},
    voice_notes: {},
  }
  const minimalParsed = AgentConfig.parse(minimal)
  for (const path of Object.keys(VALID)) {
    const entry: Record<string, unknown> = {}
    entry.default = readAt(minimalParsed, path) ?? '__absent__'
    entry.phone = values(path).map((v) => ({ v, r: checkConfigPatch(patchFor(path, v)) }))
    entry.load_missing = load(delAt(base(), path), path)
    entry.load_values = values(path).map((v) => ({ v, r: load(setAt(base(), path, v), path) }))
    if (path in VALID) {
      entry.agent = values(path).map((v) => ({
        v,
        propose: resolveConfigChanges([{ path, value: v }], current),
        card: verifyConfigPayload(
          { v: 1, base_rev: 0, reason: 'r', changes: [{ path, old: readConfigSafe(path), new: v }] },
          current,
        ),
      }))
    }
    out[path] = entry
  }
  for (const path of UNKNOWN) {
    out[path] = {
      phone: [1, 'x', null].map((v) => ({ v, r: checkConfigPatch(patchFor(path, v)) })),
      agent: [resolveConfigChanges([{ path, value: 'x' }], current)],
    }
  }
  // sections themselves: a whole-section patch, and null (which would delete the section)
  for (const s of SECTIONS)
    out[`section:${s}`] = [{}, null, 5, { surprise: 1 }].map((v) => ({ v, r: checkConfigPatch({ [s]: v }) }))
  // lists the app and the agent read
  out.lists = {
    agent_allowlist: [...AGENT_CONFIG_ALLOWLIST],
    agent_refused: [...AGENT_CONFIG_REFUSED],
    card_lines: AGENT_CONFIG_ALLOWLIST.map((p) =>
      describeChange({ path: p, old: readConfigPath(current, p), new: validFor(p) }),
    ),
    read_default: AGENT_CONFIG_ALLOWLIST.map((p) => readConfigPath(current, p)),
    patch_for_all: agentConfigPatch(
      AGENT_CONFIG_ALLOWLIST.map((p) => ({ path: p, new: validFor(p) })),
      current,
      '2026-11-09T00:00:00.000Z',
    ),
  }
  // unknown fields from a newer peer: top level, and one inside every section
  const future = base()
  future.future_thing = { a: 1 }
  for (const s of SECTIONS) (future[s] as Record<string, unknown>).future_key = 'kept?'
  const parsed = AgentConfig.parse(future) as Record<string, unknown>
  out.unknown_from_newer_peer = {
    top_level_kept: 'future_thing' in parsed,
    kept_in_section: Object.fromEntries(SECTIONS.map((s) => [s, 'future_key' in (parsed[s] as object)])),
    top_keys: Object.keys(parsed).sort(),
  }
  return out
}
function readConfigSafe(path: string) {
  return (AGENT_CONFIG_ALLOWLIST as readonly string[]).includes(path) ? readConfigPath(current, path) : null
}
function validFor(p: AgentConfigPath) {
  return p === 'quiet_window' ? { start: '22:00', end: '07:00' } : p === 'agent.name' ? 'Atlas' : VALID[p]
}

const text = (o: unknown) =>
  JSON.stringify(
    o,
    (_k, v) =>
      v === undefined ? '__undefined__' : typeof v === 'string' && v.length > 200 ? `<${v.length} chars>` : v,
    1,
  )

describe('settings parity: old code (golden) vs the code now', () => {
  if (process.env.WRITE_GOLDEN === '1') {
    it('writes the golden', () => writeFileSync(GOLDEN, `${text(probe())}\n`))
    return
  }
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>
  const now = JSON.parse(text(probe())) as Record<string, unknown>

  it('covers every setting the config file has', () => {
    expect(Object.keys(golden).length).toBeGreaterThan(30)
    expect(Object.keys(now)).toEqual(Object.keys(golden))
  })
  for (const key of allPaths) {
    it(`${key}: default, phone, agent, step-up, load and value rules are unchanged`, () => {
      expect(now[key]).toEqual(golden[key])
    })
  }
  for (const key of ['lists', 'unknown_from_newer_peer', ...SECTIONS.map((s) => `section:${s}`)]) {
    it(`${key}: unchanged`, () => expect(now[key]).toEqual(golden[key]))
  }
})
