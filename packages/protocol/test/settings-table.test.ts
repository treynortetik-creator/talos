// gate-reads: examples/config.default.json examples/config.five-threads.json docs/SPEC.md
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import fiveThreadsConfig from '../../../examples/config.five-threads.json' with { type: 'json' }
import {
  AGENT_RULES,
  AGENT_SETTING_PATHS,
  AGENT_SETTINGS_PHRASE,
  AGENT_VALUE_HINTS,
  AgentConfig,
  defineSettingsTable,
  SETTINGS_TABLE,
  type SettingPath,
  type SettingRow,
  type SettingsTableShape,
  settingsTableProblems,
} from '../src/index.ts'

const paths = Object.keys(SETTINGS_TABLE) as SettingPath[]

describe('the settings table', () => {
  it('trust_mode: the owner may write it from the app (a signed tap, no passkey), the agent never', () => {
    expect(SETTINGS_TABLE.trust_mode.phone).toBe('leaf')
    expect(SETTINGS_TABLE.trust_mode.agent).toBe(false)
    expect('stepupOnTrue' in SETTINGS_TABLE.trust_mode).toBe(false)
  })

  it('a setting with no row does not typecheck', () => {
    const { trust_mode: _gone, ...withoutTrustMode } = SETTINGS_TABLE
    // @ts-expect-error trust_mode has no row, so this is not a settings table
    defineSettingsTable(withoutTrustMode)
    const whole: SettingsTableShape = SETTINGS_TABLE
    expect(Object.keys(whole)).toEqual(paths)
  })

  it('a default in the table is what the config schema gives a file that leaves the field out', () => {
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
    const parsed = AgentConfig.parse(minimal) as Record<string, unknown>
    for (const path of paths) {
      const row = SETTINGS_TABLE[path]
      if (path === 'threads' || path === 'default_thread' || path === 'timezone') {
        expect(row.default, path).toBeUndefined() // no schema default: init writes them
        continue
      }
      const [top, sub] = path.split('.')
      const got = sub === undefined ? parsed[top as string] : (parsed[top as string] as Record<string, unknown>)[sub]
      expect(got, path).toEqual(row.default)
    }
  })

  it('every setting the example config files set has a row', () => {
    for (const [top, v] of [...Object.entries(defaultConfig), ...Object.entries(fiveThreadsConfig)]) {
      if (top === 'version' || top === 'rev') continue
      // a top-level scalar or array is one setting of its own and needs its own row
      if (v === null || typeof v !== 'object' || Array.isArray(v)) expect(paths, top).toContain(top)
      const known = (p: string) => paths.some((x) => x === p || x.startsWith(`${p}.`))
      if (v !== null && typeof v === 'object' && !Array.isArray(v) && top !== 'dedicated')
        for (const sub of Object.keys(v)) expect(known(`${top}.${sub}`) || known(top), `${top}.${sub}`).toBe(true)
    }
  })
})

type Rows = Record<string, Record<string, unknown>>
// the agent rules hold zod schemas (functions), which cannot be cloned; the rules under test do not read them
const copy = (): Rows =>
  Object.fromEntries(
    Object.entries(SETTINGS_TABLE).map(([p, r]) => {
      const { agentRule: _rule, ...rest } = r as Record<string, unknown>
      return [p, structuredClone(rest)]
    }),
  ) as Rows
const problems = (t: Rows) => settingsTableProblems(t as never)

describe('rules the table keeps so no row is silently ignored', () => {
  it("today's table breaks none of them", () => {
    expect(problems(copy())).toEqual([])
  })

  it('(a) a row beside a section row must be a section row too', () => {
    const t = copy()
    t['owner.extra'] = { phone: false, agent: false, risk: 'low', default: 'x' } // owner is open to the phone as a whole section
    expect(problems(t).join('\n')).toMatch(/owner\.extra/)
    const u = copy()
    ;(u['voice_notes.driving_until'] as Record<string, unknown>).phone = 'leaf'
    expect(problems(u).join('\n')).toMatch(/voice_notes\.driving_until/)
  })

  it('(b) no row asks for a passkey step-up (2026-11-14)', () => {
    for (const [p, r] of Object.entries(SETTINGS_TABLE)) expect('stepup' in r, p).toBe(false)
  })

  it('(c) the table problems list has nothing to say about step-up rules', () => {
    expect(problems(copy()).join('\n')).not.toMatch(/stepup|config:session|config:work/)
  })

  it('(d) phoneOffOnly only on a top-level row', () => {
    const t = copy()
    ;(t['work.label'] as Record<string, unknown>).phoneOffOnly = 'no'
    expect(problems(t).join('\n')).toMatch(/work\.label/)
  })

  it('the same four are type errors on a typed row', () => {
    const ok = { phone: 'leaf', agent: false, risk: 'low', default: undefined } as const
    // @ts-expect-error config:session on a dotted path would be dropped
    const a: SettingRow<'work.label'> = { ...ok, stepup: 'config:session' }
    // @ts-expect-error config:work on a top-level row would be ignored
    const b: SettingRow<'timezone'> = { ...ok, stepup: 'config:work' }
    // @ts-expect-error phoneOffOnly on a dotted path would be skipped
    const c: SettingRow<'work.label'> = { ...ok, phoneOffOnly: 'no' }
    expect([a, b, c]).toHaveLength(3)
  })

  it('a row for a removed setting does not typecheck', () => {
    // @ts-expect-error 'gone' is not a setting, so this is not exactly one row per setting
    defineSettingsTable({ ...SETTINGS_TABLE, gone: { phone: false, agent: false, default: undefined } })
    expect(Object.keys(SETTINGS_TABLE)).toEqual(paths)
  })
})

describe('the agent column: a setting the agent may propose carries everything the agent path needs', () => {
  it('a row with agent: true and no rule does not typecheck', () => {
    // @ts-expect-error agent: true needs an agentRule (label, words, value rules)
    const bare: SettingRow<'timezone'> = { phone: 'leaf', agent: true, default: undefined }
    // @ts-expect-error a row the agent may not change has no rule to carry
    const stray: SettingRow<'timezone'> = { ...SETTINGS_TABLE.timezone, agent: false }
    expect([bare, stray]).toHaveLength(2)
  })

  it('a new setting added to the table without its facts does not typecheck', () => {
    const { timezone: _tz, ...rest } = SETTINGS_TABLE
    // @ts-expect-error the fake path is not a setting, and `timezone` now has no row
    defineSettingsTable({ ...rest, fake_field: { phone: 'leaf', agent: true, default: undefined } })
    expect(paths).toContain('timezone')
  })

  it('exactly the agent rows have a rule, and each has a label, words, a hint and a value rule that works', () => {
    for (const path of paths) {
      const row = SETTINGS_TABLE[path] as SettingRow
      expect(row.agentRule !== undefined, path).toBe(row.agent)
    }
    expect(Object.keys(AGENT_RULES)).toEqual([...AGENT_SETTING_PATHS])
    for (const p of AGENT_SETTING_PATHS) {
      const r = AGENT_RULES[p]
      expect(r.label.length, p).toBeGreaterThan(0)
      expect(r.phrase.length, p).toBeGreaterThan(0)
      expect(r.hint.length, p).toBeGreaterThan(0)
      expect(r.value.safeParse(Symbol('no')).success, p).toBe(false) // refuses a value of no valid type
    }
  })

  it('the words the agent is told are built from the rows, in row order', () => {
    expect(AGENT_SETTINGS_PHRASE).toBe(
      "agent name, the owner's name, threads, the default thread, timezone, quiet hours, notifications on or off, thread names in notifications, spoken replies, driving mode, the work alert thread, the work section name, the work note, the model list, the memory browser, how long attachments are kept, which kinds of approvals are always allowed, the thread fence (developer), the notes lookup for thread sessions (developer), the extra lock on protected files (OS sandbox), continuing at the usage limit, the settings lock (on only), thread sessions, the app theme, whether new threads use the SDK runtime, whether the Mac app updates itself, whether the Mac app unsticks Main and whether the Mac stays awake on power",
    )
    expect(AGENT_VALUE_HINTS.startsWith('agent.name (1-32 chars), owner.display_name (1-40 chars)')).toBe(true)
    expect(AGENT_VALUE_HINTS.endsWith('keep_awake_on_ac (true or false; the Mac app applies it)')).toBe(true)
  })

  it('the spec quotes the same list of settings the agent is told', () => {
    const spec = readFileSync(new URL('../../../docs/SPEC.md', import.meta.url), 'utf8').replace(/\s*\n>\s*/g, ' ')
    expect(spec).toContain(AGENT_SETTINGS_PHRASE)
  })
})
