// The old value of a setting config.json does not have: null on the card, so it survives the JSON the payload travels in, and
// "not set" in words. Every setting the agent may propose is asked, on a config that leaves out all it can.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AGENT_CONFIG_ALLOWLIST,
  AgentConfig,
  type AgentConfigPath,
  ConfigCardPayload,
  cardOffersAlways,
  configHolds,
  describeValue,
  readConfigPath,
  resolveConfigChanges,
  THREAD_FIELDS,
  verifyConfigPayload,
} from '../src/index.ts'

const bare = AgentConfig.parse({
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
})
const paths: string[] = [
  ...AGENT_CONFIG_ALLOWLIST.filter((p) => p !== 'threads'),
  ...THREAD_FIELDS.map((f) => `threads.general.${f}`),
]
const payload = (changes: unknown[]) => JSON.parse(JSON.stringify({ v: 1, base_rev: 0, reason: 'r', changes }))

describe('a setting with no value yet', () => {
  it.each(paths)('%s: its old value survives JSON and never reads undefined or null', (p) => {
    const old = readConfigPath(bare, p as AgentConfigPath)
    expect(old).not.toBeUndefined()
    expect(payload([{ path: p, old, new: 1 }]).changes[0]).toHaveProperty('old')
    expect(describeValue(p as AgentConfigPath, old, bare)).not.toMatch(/undefined|null/)
  })

  it('a payload without the old value is judged as "not set": stale once the setting has one', () => {
    const card = payload([{ path: 'work.thread', new: 'general' }])
    expect(verifyConfigPayload(card, bare)).toMatchObject({ ok: true })
    const set = { ...bare, work: { ...bare.work, thread: 'general' } }
    expect(verifyConfigPayload(card, set)).toMatchObject({ ok: false, stale: true })
  })

  it('a payload without the old value of a setting that has one is refused', () => {
    expect(verifyConfigPayload(payload([{ path: 'timezone', new: 'Europe/Paris' }]), bare)).toMatchObject({
      ok: false,
      stale: true,
    })
  })

  it('an unknown key in the payload is still refused', () => {
    expect(ConfigCardPayload.safeParse(payload([{ path: 'work.thread', new: 'general', extra: 1 }])).success).toBe(
      false,
    )
  })

  it('a card drawn on a value is stale once the setting is unset', () => {
    const card = payload([{ path: 'work.thread', old: 'inbox', new: 'general' }])
    expect(verifyConfigPayload(card, bare)).toMatchObject({ ok: false, stale: true })
  })

  it('a thread that is gone is not a value of null: its card is stale, and it never reads back as saved', () => {
    const p = 'threads.gone.parent' as AgentConfigPath
    expect(verifyConfigPayload(payload([{ path: p, old: null, new: 'general' }]), bare)).toMatchObject({
      ok: false,
      stale: true,
    })
    expect(configHolds(bare, p, null)).toBe(false)
  })

  it.each([
    ['unstick_main', true, true],
    ['keep_awake_on_ac', true, true],
    ['sdk_default', true, false],
    ['auto_update', true, false],
    ['work.thread', 'general', false],
  ])(
    '%s: its card, readable now, offers "Always allow" only for a low setting (old value null or absent)',
    (path, v, offers) => {
      for (const old of [null, undefined]) {
        const card = { kind: 'config', risk: 'low', fields: [], payload: payload([{ path, old, new: v }]) }
        expect(cardOffersAlways(card)).toBe(offers)
        expect(cardOffersAlways(card, bare)).toBe(offers)
      }
    },
  )

  it('an absent old value never opens "Always allow" for a setting that is kept from it', () => {
    for (const c of [
      { path: 'media_keep_days', new: 1 },
      { path: 'always_allow', new: ['email'] },
      { path: 'dev.thread_fence', new: false },
      { path: 'quiet_window', new: { start: '22:00', end: '07:00' } },
    ]) {
      expect(ConfigCardPayload.safeParse(payload([c])).success).toBe(true)
      expect(cardOffersAlways({ kind: 'config', risk: 'low', fields: [], payload: payload([c]) }, bare)).toBe(false)
    }
  })

  it('the four Mac app switches resolve with null as the old value', () => {
    for (const path of ['sdk_default', 'auto_update', 'unstick_main', 'keep_awake_on_ac'])
      expect(resolveConfigChanges([{ path, value: true }], bare)).toEqual({
        ok: true,
        changes: [{ path, old: null, new: true }],
      })
  })
})
