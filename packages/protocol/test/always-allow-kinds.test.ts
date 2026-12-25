// "Always allow" on every action kind (owner, 2026-11-21): the grantable kinds, the config trust keys, and which cards offer it.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  AlwaysAllowList,
  alwaysKindOffered,
  CLI_FIELD_KEY,
  cardOffersAlways,
  configChangesOfferAlways,
  isConfigNeverPass,
  isConfigTrustPath,
  SEND_KINDS,
} from '../src/index.ts'

const card = (over: Record<string, unknown> = {}) => ({ kind: 'generic', risk: 'low', fields: [], ...over })
const cfg = (...changes: Array<[string, unknown, unknown]>) =>
  card({
    kind: 'config',
    payload: { v: 1, base_rev: 1, reason: 'why', changes: changes.map(([path, o, n]) => ({ path, old: o, new: n })) },
  })

it('a grant left from the removed Undo is dropped and the other grants stay', () => {
  const kept = { kind: 'email', destination: null }
  expect(AlwaysAllowList.parse([{ kind: 'undo', destination: null }, kept])).toEqual([kept])
})

describe('CONFIG_TRUST_KEYS', () => {
  it.each([
    ['always_allow', true],
    ['settings_lock', true],
    ['dev.thread_fence', true],
    ['threads', true],
    ['threads.trip', true],
    ['threads.trip.session', true],
    ['threads.trip.session_opts.cwd', true],
    ['threads.trip.mcp_allow', true],
    ['agent.name', false],
    ['dev.note_lookup', false],
    ['threadsafe', false],
  ])('%s is a trust path: %s', (path, yes) => expect(isConfigTrustPath(path)).toBe(yes))
})

describe('which cards offer Always allow', () => {
  it.each([...SEND_KINDS, 'generic'])('a %s card does', (kind) => expect(cardOffersAlways(card({ kind }))).toBe(true))
  it.each(['decision', 'dialog', 'permission', 'app_action'])('a %s card does not', (kind) =>
    expect(cardOffersAlways(card({ kind }))).toBe(false),
  )
  it('a card of talos-app commands does not (a notification cannot approve it either)', () => {
    expect(cardOffersAlways(card({ fields: [{ key: CLI_FIELD_KEY }] }))).toBe(false)
  })
  it.each(['permission_mode', 'update_resend', 'screen_allow', 'peer_address'])('a %s card does not', (k) =>
    expect(cardOffersAlways(card({ kind: 'config', payload: { [k]: { x: 1 } } }))).toBe(false),
  )
  it('an ordinary settings card does', () => {
    expect(cardOffersAlways(cfg(['agent.name', 'Talos', 'Hal']))).toBe(true)
    expect(cardOffersAlways(cfg(['dev.note_lookup', true, false]))).toBe(true) // off only
  })
  it.each([
    'always_allow',
    'settings_lock',
    'dev.thread_fence',
    'threads.trip.model',
    'threads.trip.session',
    'default_thread',
  ])('a settings card for %s does not', (path) => expect(cardOffersAlways(cfg([path, 'a', 'b']))).toBe(false))
  it('a settings card that is high, unreadable or mixed does not', () => {
    expect(cardOffersAlways({ ...cfg(['agent.name', 'Talos', 'Hal']), risk: 'high' })).toBe(false)
    expect(cardOffersAlways(card({ kind: 'config', payload: { v: 1, changes: 3 } }))).toBe(false)
    expect(cardOffersAlways(card({ kind: 'config' }))).toBe(false)
    expect(cardOffersAlways(cfg(['agent.name', 'a', 'b'], ['settings_lock', false, true]))).toBe(false)
    expect(configChangesOfferAlways([])).toBe(false)
  })
})

describe('rows that can be made high by their value (alsoHigh)', () => {
  const config = AgentConfig.parse(defaultConfig)
  it('quiet_window: the bridge refuses a set, and a set is not a turn off', () => {
    const set = [{ path: 'quiet_window', old: null, new: { start: '22:00', end: '07:00' } }]
    expect(configChangesOfferAlways(set, config)).toBe(false)
    expect(cardOffersAlways(cfg(['quiet_window', null, set[0]?.new]), config)).toBe(false)
    // turning it off is low on the table; the app still refuses (it cannot tell), the bridge passes it
    expect(configChangesOfferAlways([{ path: 'quiet_window', old: set[0]?.new, new: null }], config)).toBe(true)
  })
})

describe('CONFIG_NEVER_PASS', () => {
  it.each([
    ['memory_browser', false, true, true],
    ['memory_browser', true, false, false],
    ['dev.note_lookup', false, true, true],
    ['dev.note_lookup', true, false, false],
    ['media_keep_days', null, 30, true],
    ['media_keep_days', 60, 30, true],
    ['media_keep_days', 30, 60, false],
    ['media_keep_days', 30, null, false],
  ])('%s %s -> %s never passes: %s', (path, o, n, never) => {
    expect(isConfigNeverPass({ path, old: o, new: n })).toBe(never)
    expect(cardOffersAlways(cfg([path, o, n]))).toBe(!never)
  })
})

describe('a schedule card', () => {
  const sched = (risk: string, own?: string) => card({ kind: 'schedule', risk, payload: own ? { own_risk: own } : {} })
  it('offers Always allow only when it is low risk by its own measure, whatever trust mode made of the card risk', () => {
    expect(cardOffersAlways(sched('low', 'low'))).toBe(true)
    expect(cardOffersAlways(sched('high', 'low'))).toBe(false)
    // trust mode mints every schedule card low; the change's own risk is what counts
    expect(cardOffersAlways(sched('low', 'high'))).toBe(false)
    // an older card without it reads as high
    expect(cardOffersAlways(sched('low'))).toBe(false)
  })
})

describe('always-allow/2 (version skew)', () => {
  it('the send kinds need /1 alone; the newer kinds need /2 too', () => {
    const v1 = [ALWAYS_ALLOW_FEATURE]
    const v2 = [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_2_FEATURE]
    for (const k of SEND_KINDS) {
      expect(alwaysKindOffered(v1, k)).toBe(true)
      expect(alwaysKindOffered([], k)).toBe(false)
    }
    for (const k of ['generic', 'schedule', 'config']) {
      expect(alwaysKindOffered(v1, k)).toBe(false)
      expect(alwaysKindOffered(v2, k)).toBe(true)
    }
    expect(alwaysKindOffered(undefined, 'email')).toBe(false)
  })
})
