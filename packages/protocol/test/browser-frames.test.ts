// The browser panel's frames (frames-browser.ts, feature browser-view/1): a stream of its own, copied closely from the terminal's.
// None of these is durable, consumable or stored. Every schema is strict with no defaults, so a frame that parses is exactly what
// was sent. MUST_REJECT lists the bodies each frame refuses; the control beside it is the same frame without the fault.
import { describe, expect, it } from 'vitest'
import {
  AppToRelay,
  BROWSER_FRAME_TYPES,
  BROWSER_JPEG_MAX_BYTES,
  BROWSER_SHOWN_URL_MAX,
  BROWSER_SIZE_MAX,
  BROWSER_TITLE_MAX,
  BridgeToRelay,
  b64urlEncode,
  CONSUMABLE_FRAME_TYPES,
  DIRECTION_TYPES,
  DURABLE_FRAME_TYPES,
  FRAME_SETS,
  OWNER_FRAME_TYPES,
  parseFrame,
  RelayToApp,
  RelayToBridge,
  verifyOwnerFrame,
} from '../src/index.ts'
import { loadFixtures, loadTestKey } from './helpers.ts'

const fixtures = loadFixtures()
const clone = <T>(v: T): Record<string, unknown> => structuredClone(v) as Record<string, unknown>
const jpeg = (n: number) => b64urlEncode(new Uint8Array(n).fill(0x41))

const OWNER = ['browser.open', 'browser.close', 'browser.input'] as const
const TO_APP = ['browser.frame', 'browser.tabs', 'browser.install', 'browser.closed'] as const

describe('browser.* frame set', () => {
  it('open, close and input are owner-signed; the credit and everything the Mac sends are not', () => {
    for (const t of OWNER) expect(OWNER_FRAME_TYPES as readonly string[]).toContain(t)
    for (const t of ['browser.ack', ...TO_APP]) expect(OWNER_FRAME_TYPES as readonly string[]).not.toContain(t)
    for (const t of OWNER) expect(FRAME_SETS.deviceChecked.has(t), t).toBe(true)
    for (const t of ['browser.ack', ...TO_APP]) expect(FRAME_SETS.deviceChecked.has(t), t).toBe(false)
  })

  it('never durable, never consumable, never pairing: the stream is not on the chat path', () => {
    for (const t of BROWSER_FRAME_TYPES) {
      expect(DURABLE_FRAME_TYPES as readonly string[]).not.toContain(t)
      expect(CONSUMABLE_FRAME_TYPES as readonly string[]).not.toContain(t)
      expect(FRAME_SETS.pairingIn.has(t), t).toBe(false)
      expect(FRAME_SETS.pairingOut.has(t), t).toBe(false)
      expect(FRAME_SETS.bridgeToApps.has(t), t).toBe(false)
      expect(FRAME_SETS.ephemeralRead.has(t) || !(OWNER as readonly string[]).includes(t), t).toBe(true)
    }
  })

  it('each frame travels only its own ways', () => {
    const where = (t: string) =>
      Object.entries(DIRECTION_TYPES)
        .filter(([, list]) => (list as readonly string[]).includes(t))
        .map(([d]) => d)
        .sort()
    for (const t of [...OWNER, 'browser.ack']) expect(where(t), t).toEqual(['app_to_relay', 'relay_to_bridge'])
    for (const t of ['browser.frame', 'browser.tabs', 'browser.install'])
      expect(where(t), t).toEqual(['bridge_to_relay', 'relay_to_app'])
    // the relay says browser.closed itself, both ways: to the page for a lag, and to the Mac when the page's socket has gone
    // (it cannot sign a browser.close for the owner)
    expect(where('browser.closed')).toEqual(['bridge_to_relay', 'relay_to_app', 'relay_to_bridge'])
    expect(AppToRelay.safeParse(fixtures['browser.frame']).success).toBe(false)
    expect(RelayToApp.safeParse(fixtures['browser.frame']).success).toBe(true)
    expect(BridgeToRelay.safeParse(fixtures['browser.frame']).success).toBe(true)
    expect(RelayToBridge.safeParse(fixtures['browser.open']).success).toBe(true)
    expect(RelayToApp.safeParse(fixtures['browser.input']).success).toBe(false)
    expect(BridgeToRelay.safeParse(fixtures['browser.input']).success).toBe(false)
  })

  it('the signed ones verify under the test key, and a changed byte does not', async () => {
    const key = loadTestKey()
    for (const t of OWNER) {
      expect(await verifyOwnerFrame(fixtures[t] as Record<string, unknown>, key.publicJwk), t).toBe(true)
      expect(await verifyOwnerFrame({ ...clone(fixtures[t]), view_id: `bv_${'0'.repeat(26)}` }, key.publicJwk), t).toBe(
        false,
      )
    }
  })

  it('a signed input cannot have its event changed after signing', async () => {
    const key = loadTestKey()
    const f = clone(fixtures['browser.input'])
    const ev = f.ev as Record<string, unknown>
    expect(await verifyOwnerFrame({ ...f, ev: { ...ev, x: 641 } }, key.publicJwk)).toBe(false)
  })
})

describe('browser.frame and browser.tabs', () => {
  it('browser.closed keeps its old shape: installable_mb is refused there (an older page parses it strictly and would drop the close)', () => {
    const closed = { ...clone(fixtures['browser.closed']), why: 'refused', reason: 'Not installed.' }
    expect(parseFrame({ ...closed, installable_mb: 190 }).ok).toBe(false)
  })
  it('an old browser.closed and browser.open (no new field) still parse to exactly what was sent', () => {
    for (const t of ['browser.open', 'browser.closed'] as const) {
      const r = parseFrame(fixtures[t])
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.frame).toEqual(fixtures[t])
    }
  })
})

type Case = [string, (f: Record<string, unknown>) => Record<string, unknown>]
const without = (k: string): Case => [`no ${k}`, (f) => (({ [k]: _x, ...rest }) => rest)(f)]
const set = (name: string, k: string, v: unknown): Case => [name, (f) => ({ ...f, [k]: v })]

const COMMON: Case[] = [
  ['an extra field', (f) => ({ ...f, extra: 1 })],
  set('a view_id that is not bv_ + a ULID', 'view_id', 'bv_short'),
  set('a view_id of another kind', 'view_id', `tm_${'0'.repeat(26)}`),
  without('view_id'),
]
const SIGNED: Case[] = [without('osig'), without('device_id'), set('a DER-length osig', 'osig', 'A'.repeat(90))]
const UNSIGNED_WITH_SIG: Case = [
  'a signature on an unsigned frame',
  (f) => ({ ...f, osig: 'A'.repeat(86), device_id: 'd_aaaaaaaaaaaaaaaaaaaa' }),
]
const MUST_REJECT: Record<(typeof BROWSER_FRAME_TYPES)[number], Case[]> = {
  'browser.open': [
    ...COMMON,
    ...SIGNED,
    set('install that is not the literal true', 'install', false),
    set('zero width', 'max_w', 0),
    set('a width past the bound', 'max_w', BROWSER_SIZE_MAX + 1),
    set('a fractional height', 'max_h', 800.5),
    set('a height as a string', 'max_h', '800'),
    without('max_w'),
    without('max_h'),
  ],
  'browser.close': [
    ...COMMON,
    ...SIGNED,
    set('a reason that is not a word', 'why', 'Closed By Me!'),
    set('an enormous reason', 'why', 'x'.repeat(200)),
    set('an empty reason', 'why', ''),
  ],
  'browser.input': [
    ...COMMON,
    ...SIGNED,
    set('n = 0', 'n', 0),
    set('a negative n', 'n', -1),
    set('n as a string', 'n', '1'),
    set('n past the safe integers', 'n', Number.MAX_SAFE_INTEGER + 2),
    without('n'),
    without('ev'),
    set('an event that is not an object', 'ev', 'click'),
    set('a null event', 'ev', null),
    set('a click with a modifier twice', 'ev', {
      type: 'click',
      x: 1,
      y: 2,
      button: 'left',
      count: 1,
      mods: ['shift', 'shift'],
    }),
  ],
  'browser.ack': [
    ...COMMON,
    UNSIGNED_WITH_SIG,
    set('a negative credit', 'upto', -1),
    set('a fractional credit', 'upto', 1.5),
    set('a credit that is not a number', 'upto', 'a lot'),
    without('upto'),
  ],
  'browser.frame': [
    ...COMMON,
    UNSIGNED_WITH_SIG,
    set('a negative seq', 'seq', -1),
    without('seq'),
    set('a tab_id with a slash', 'tab_id', 'a/b'),
    without('tab_id'),
    set('zero width', 'w', 0),
    set('a width past the bound', 'w', BROWSER_SIZE_MAX + 1),
    set('a fractional height', 'h', 10.5),
    without('h'),
    set('base64 with padding', 'jpeg', '_9j_4A=='),
    set('standard-alphabet characters', 'jpeg', '/9j+4A'),
    set('a length that no byte count makes', 'jpeg', 'QUJDR'),
    set('a space inside', 'jpeg', 'QU JD'),
    set('an empty picture', 'jpeg', ''),
    set('a picture that is not text', 'jpeg', 12),
    without('jpeg'),
    ['a picture one byte over the cap', (f) => ({ ...f, jpeg: jpeg(BROWSER_JPEG_MAX_BYTES + 1) })],
    ['a 192 KiB picture (the spec number does not fit a frame)', (f) => ({ ...f, jpeg: jpeg(192 * 1024) })],
    set('a url over 2 KiB', 'url', 'x'.repeat(BROWSER_SHOWN_URL_MAX + 1)),
    without('url'),
    set('a title over 512', 'title', 'x'.repeat(BROWSER_TITLE_MAX + 1)),
    without('title'),
  ],
  'browser.tabs': [
    ...COMMON,
    UNSIGNED_WITH_SIG,
    set('tabs that is not a list', 'tabs', 'none'),
    without('tabs'),
    set('a tab with no active flag', 'tabs', [{ tab_id: 'a', url: 'about:blank', title: '' }]),
    set('a tab with a bad id', 'tabs', [{ tab_id: 'a b', url: 'about:blank', title: '', active: true }]),
  ],
  'browser.install': [
    ...COMMON,
    UNSIGNED_WITH_SIG,
    set('a percent below 0', 'pct', -1),
    set('a percent above 100', 'pct', 101),
    set('a fractional percent', 'pct', 12.5),
    set('a percent as a string', 'pct', '12'),
    without('pct'),
  ],
  'browser.closed': [
    ...COMMON,
    UNSIGNED_WITH_SIG,
    set('a reason that is not a word', 'why', 'Not A Word!'),
    set('a wrong-case reason', 'why', 'Lag'),
    set('an empty reason', 'why', ''),
    without('why'),
  ],
}

describe('MUST_REJECT: every browser.* frame refuses what it must', () => {
  for (const t of BROWSER_FRAME_TYPES) {
    it(`${t}: the control parses, then each fault is refused`, () => {
      const good = clone(fixtures[t])
      expect(parseFrame(good).ok, `${t} control`).toBe(true)
      expect(MUST_REJECT[t].length).toBeGreaterThanOrEqual(5)
      for (const [name, mutate] of MUST_REJECT[t]) {
        const r = parseFrame(mutate(clone(good)))
        expect(r.ok, `${t}: ${name}`).toBe(false)
      }
    })
  }
})
