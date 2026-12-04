// `card.code` (feature card-code/1): the one-time pairing code of a `peer link` card, sent once by the Mac to the app socket that
// approved the card. It is a transient frame: never durable, consumed or stamped, and its schema is strict with no defaults, so a frame
// that parses is exactly what was sent. MUST_REJECT lists the bodies it refuses; the control is the same frame without the fault.
import { describe, expect, it } from 'vitest'
import {
  BridgeToRelay,
  CARD_CODE_FEATURE,
  DIRECTION_TYPES,
  DURABLE_FRAME_TYPES,
  FRAME_SETS,
  FRAME_TABLE,
  parseFrame,
  routes as protocolRoutes,
  RelayToApp,
  RelayToBridge,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const good = () => structuredClone(loadFixtures()['card.code']) as Record<string, unknown>
const set = (
  name: string,
  k: string,
  v: unknown,
): [string, (f: Record<string, unknown>) => Record<string, unknown>] => [name, (f) => ({ ...f, [k]: v })]
const without = (k: string): [string, (f: Record<string, unknown>) => Record<string, unknown>] => [
  `no ${k}`,
  (f) => {
    const { [k]: _gone, ...rest } = f
    return rest
  },
]
const HOST = 'talos-link:relay.example.com'
const CONN = 'cn_abcdefghijklmnopqrstuv'
const TOKEN = 'A'.repeat(43)

const MUST_REJECT: Array<[string, (f: Record<string, unknown>) => Record<string, unknown>]> = [
  ['an extra field', (f) => ({ ...f, extra: 1 })],
  ['a signature on an unsigned frame', (f) => ({ ...f, osig: 'A'.repeat(86), device_id: 'd_aaaaaaaaaaaaaaaaaaaa' })],
  ['a relay stamp that is not ours to read as a number', (f) => ({ ...f, relay: { seq: 'x', received_at: 'now' } })],
  without('ref'),
  without('card_id'),
  without('code'),
  set('a ref that is not a ULID', 'ref', 'not-a-ulid'),
  set('a card_id that is not c_ + a ULID', 'card_id', 'c_short'),
  set('a code that is not text', 'code', 12),
  set('an empty code', 'code', ''),
  set('a code of another scheme', 'code', `https://relay.example.com/${CONN}/${TOKEN}`),
  set('a code with an IP literal host', 'code', `talos-link:10.0.0.1/${CONN}/${TOKEN}`),
  set('a code with a port that is not 443', 'code', `${HOST}:8080/${CONN}/${TOKEN}`),
  set('a code with an extra path part', 'code', `${HOST}/${CONN}/${TOKEN}/more`),
  set('a code with a query', 'code', `${HOST}/${CONN}/${TOKEN}?x=1`),
  set('a code with surrounding space', 'code', ` ${HOST}/${CONN}/${TOKEN}`),
  set('a code with a trailing newline', 'code', `${HOST}/${CONN}/${TOKEN}\n`),
  set('a code with a bad conn id', 'code', `${HOST}/cn_short/${TOKEN}`),
  set('a code with a short token', 'code', `${HOST}/${CONN}/short`),
  set('a code over the length cap', 'code', `${HOST}/${CONN}/${'A'.repeat(400)}`),
]

describe('card.code is a transient frame from the Mac to the app that approved the card', () => {
  it('the fixture parses (the control), and the code is the exact text that came in', () => {
    const f = good()
    const r = parseFrame(f)
    expect(r.ok).toBe(true)
    expect(r.ok && (r.frame as { code: string }).code).toBe(f.code)
  })

  it('MUST_REJECT: each fault is refused', () => {
    expect(MUST_REJECT.length).toBeGreaterThanOrEqual(15)
    for (const [name, mutate] of MUST_REJECT) expect(parseFrame(mutate(good())).ok, name).toBe(false)
  })

  it('a refusal says where, and never carries the code', () => {
    const f = { ...good(), code: `${HOST}/${CONN}/short` }
    const r = parseFrame(f)
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain('relay.example.com')
    expect(JSON.stringify(r)).not.toContain(CONN)
  })

  it('travels from the Mac to the relay and from the relay to the app, and no other way', () => {
    expect(DIRECTION_TYPES.bridge_to_relay).toContain('card.code')
    expect(DIRECTION_TYPES.relay_to_app).toContain('card.code')
    expect(DIRECTION_TYPES.app_to_relay).not.toContain('card.code')
    expect(DIRECTION_TYPES.relay_to_bridge).not.toContain('card.code')
    expect(parseFrame(good(), { direction: 'bridge_to_relay' }).ok).toBe(true)
    expect(parseFrame(good(), { direction: 'relay_to_app' }).ok).toBe(true)
    expect(parseFrame(good(), { direction: 'app_to_relay' }).ok).toBe(false)
    expect(parseFrame(good(), { direction: 'relay_to_bridge' }).ok).toBe(false)
    expect(BridgeToRelay.safeParse(good()).success).toBe(true)
    expect(RelayToApp.safeParse(good()).success).toBe(true)
    expect(RelayToBridge.safeParse(good()).success).toBe(false)
  })

  it('is on no durable, consumable, owner, stored or paired list: the relay keeps nothing of it', () => {
    const row = FRAME_TABLE['card.code']
    expect(row).toMatchObject({ durable: false, consume: 'none', signed: null, pairing: 'none', toApps: false })
    expect(row.ephemeral).toBe('card_code')
    expect(DURABLE_FRAME_TYPES).not.toContain('card.code')
    for (const [name, set] of Object.entries(FRAME_SETS)) expect(set.has('card.code'), name).toBe(false)
  })

  it('cannot be posted over HTTP: the Mac sends it on its live socket or not at all', () => {
    expect(protocolRoutes.bridgePost.req.safeParse(good()).success).toBe(false)
  })

  it('the feature is named card-code/1', () => {
    expect(CARD_CODE_FEATURE).toBe('card-code/1')
  })
})
