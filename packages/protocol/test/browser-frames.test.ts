// The browser panel's frames (frames-browser.ts, feature browser-view/1): a stream of its own, copied closely from the terminal's.
// None of these is durable, consumable or stored. Every schema is strict with no defaults, so a frame that parses is exactly what
// was sent. MUST_REJECT lists the bodies each frame refuses; the control beside it is the same frame without the fault.
import { describe, expect, it } from 'vitest'
import {
  AppToRelay,
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_CLOSED_WHY,
  BROWSER_FRAME_TYPES,
  BROWSER_INPUT_PER_S,
  BROWSER_JPEG_MAX_BYTES,
  BROWSER_MAX_OPEN,
  BROWSER_REASON_MAX,
  BROWSER_SHOWN_URL_MAX,
  BROWSER_SIZE_MAX,
  BROWSER_SOCKET_BUFFER_MAX,
  BROWSER_TABS_MAX,
  BROWSER_TEXT_MAX,
  BROWSER_TITLE_MAX,
  BROWSER_URL_MAX,
  BROWSER_VIEW_FEATURE,
  BROWSER_WINDOW_BYTES,
  BROWSER_WINDOW_FRAMES,
  BridgeToRelay,
  b64urlEncode,
  CONSUMABLE_FRAME_TYPES,
  DIRECTION_TYPES,
  DURABLE_FRAME_TYPES,
  FRAME_SETS,
  MAX_FRAME_BYTES,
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
  it('the eight frames are known, with a fixture each, and the feature is named', () => {
    expect([...BROWSER_FRAME_TYPES].sort()).toEqual(
      [
        'browser.ack',
        'browser.close',
        'browser.closed',
        'browser.frame',
        'browser.input',
        'browser.install',
        'browser.open',
        'browser.tabs',
      ].sort(),
    )
    for (const t of BROWSER_FRAME_TYPES) expect(fixtures[t], `fixture ${t}`).toBeDefined()
    expect(BROWSER_VIEW_FEATURE).toBe('browser-view/1')
  })

  it('the numbers are the spec ones', () => {
    expect(BROWSER_WINDOW_FRAMES).toBe(3)
    expect(BROWSER_WINDOW_BYTES).toBe(512 * 1024)
    expect(BROWSER_MAX_OPEN).toBe(2)
    expect(BROWSER_INPUT_PER_S).toBe(60)
    expect(BROWSER_SOCKET_BUFFER_MAX).toBe(1024 * 1024)
    expect([...BROWSER_CLOSED_WHY]).toEqual(['lag', 'gone', 'refused', 'ended'])
  })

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

  it('a good frame parses to exactly what was sent: no default adds a field', () => {
    for (const t of BROWSER_FRAME_TYPES) {
      const r = parseFrame(fixtures[t])
      expect(r.ok, t).toBe(true)
      if (r.ok) expect(r.frame).toEqual(fixtures[t])
    }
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

describe('browser.input events', () => {
  const input = (ev: unknown) => ({ ...clone(fixtures['browser.input']), ev })
  const GOOD: Record<string, unknown>[] = [
    { type: 'click', x: 10, y: 20, button: 'left', count: 1 },
    { type: 'click', x: 0, y: 0, button: 'right', count: 3 },
    { type: 'click', x: 10, y: 20, button: 'left', count: 1, mods: ['meta'] },
    { type: 'click', x: 10, y: 20, button: 'middle', count: 1, mods: ['alt', 'ctrl', 'meta', 'shift'] },
    { type: 'move', x: 4096, y: 4096 },
    { type: 'down', x: 5, y: 6, button: 'left' },
    { type: 'up', x: 5, y: 6, button: 'middle' },
    { type: 'wheel', x: 1, y: 2, dx: 0, dy: -120 },
    { type: 'key', key: 'a', code: 'KeyA', mods: [], down: true },
    { type: 'key', key: 'Enter', code: 'Enter', mods: ['ctrl', 'shift'], down: false },
    { type: 'text', s: 'hello' },
    { type: 'nav', url: 'https://example.com/a?b=c#d' },
    { type: 'nav', url: 'http://example.com' },
    { type: 'nav', url: 'about:blank' },
    { type: 'back' },
    { type: 'forward' },
    { type: 'reload' },
    { type: 'tab', op: 'select', tab_id: 'ABC123' },
    { type: 'tab', op: 'close', tab_id: 'ABC123' },
    { type: 'tab', op: 'new' },
  ]
  it('each event type round-trips exactly', () => {
    for (const ev of GOOD) {
      const r = parseFrame(input(ev))
      expect(r.ok, JSON.stringify(ev)).toBe(true)
      if (r.ok) expect((r.frame as unknown as { ev: unknown }).ev).toEqual(ev)
    }
  })

  const BAD: [string, unknown][] = [
    ['an unknown type', { type: 'drag', x: 1, y: 2 }],
    ['no type', { x: 1, y: 2 }],
    ['an extra field on a click', { type: 'click', x: 1, y: 2, button: 'left', count: 1, extra: 1 }],
    ['an extra field on back', { type: 'back', url: 'https://example.com' }],
    ['a click without a count', { type: 'click', x: 1, y: 2, button: 'left' }],
    ['a click count of 0', { type: 'click', x: 1, y: 2, button: 'left', count: 0 }],
    ['a click count of 4', { type: 'click', x: 1, y: 2, button: 'left', count: 4 }],
    ['a fractional count', { type: 'click', x: 1, y: 2, button: 'left', count: 1.5 }],
    ['an unknown button', { type: 'click', x: 1, y: 2, button: 'back', count: 1 }],
    ['a click with an unknown modifier', { type: 'click', x: 1, y: 2, button: 'left', count: 1, mods: ['super'] }],
    ['a click with a modifier twice', { type: 'click', x: 1, y: 2, button: 'left', count: 1, mods: ['meta', 'meta'] }],
    [
      'a click with five modifiers',
      { type: 'click', x: 1, y: 2, button: 'left', count: 1, mods: ['alt', 'ctrl', 'meta', 'shift', 'alt'] },
    ],
    ['a click with mods that are not a list', { type: 'click', x: 1, y: 2, button: 'left', count: 1, mods: 'meta' }],
    ['a down with modifiers', { type: 'down', x: 1, y: 2, button: 'left', mods: ['meta'] }],
    ['a down without a button', { type: 'down', x: 1, y: 2 }],
    ['an up with an unknown button', { type: 'up', x: 1, y: 2, button: 'back' }],
    ['a down with a count', { type: 'down', x: 1, y: 2, button: 'left', count: 1 }],
    ['an up past the frame size', { type: 'up', x: 4097, y: 2, button: 'left' }],
    ['a negative x', { type: 'move', x: -1, y: 2 }],
    ['an x past the frame size', { type: 'move', x: BROWSER_SIZE_MAX + 1, y: 2 }],
    ['a fractional y', { type: 'move', x: 1, y: 2.5 }],
    ['x as a string', { type: 'move', x: '1', y: 2 }],
    ['a wheel dx past the bound', { type: 'wheel', x: 1, y: 2, dx: 10_001, dy: 0 }],
    ['a wheel dy past the bound', { type: 'wheel', x: 1, y: 2, dx: 0, dy: -10_001 }],
    ['a fractional wheel', { type: 'wheel', x: 1, y: 2, dx: 0.5, dy: 0 }],
    ['an empty key', { type: 'key', key: '', code: 'KeyA', mods: [], down: true }],
    ['a key over 32 characters', { type: 'key', key: 'k'.repeat(33), code: 'KeyA', mods: [], down: true }],
    ['a code over 32 characters', { type: 'key', key: 'a', code: 'c'.repeat(33), mods: [], down: true }],
    ['an unknown modifier', { type: 'key', key: 'a', code: 'KeyA', mods: ['super'], down: true }],
    ['a modifier twice', { type: 'key', key: 'a', code: 'KeyA', mods: ['alt', 'alt'], down: true }],
    [
      'five modifiers',
      { type: 'key', key: 'a', code: 'KeyA', mods: ['alt', 'ctrl', 'meta', 'shift', 'alt'], down: true },
    ],
    ['down as a string', { type: 'key', key: 'a', code: 'KeyA', mods: [], down: 'yes' }],
    ['key without mods', { type: 'key', key: 'a', code: 'KeyA', down: true }],
    ['empty text', { type: 'text', s: '' }],
    ['text over 1024 characters', { type: 'text', s: 'x'.repeat(BROWSER_TEXT_MAX + 1) }],
    ['a javascript: address', { type: 'nav', url: 'javascript:alert(1)' }],
    ['a file: address', { type: 'nav', url: 'file:///etc/passwd' }],
    ['a data: address', { type: 'nav', url: 'data:text/html,hi' }],
    ['a chrome: address', { type: 'nav', url: 'chrome://settings' }],
    ['about:srcdoc', { type: 'nav', url: 'about:srcdoc' }],
    ['an address with no host', { type: 'nav', url: 'https://' }],
    ['a relative address', { type: 'nav', url: '/path' }],
    ['an address with a space', { type: 'nav', url: 'https://example.com/a b' }],
    ['an address with a newline', { type: 'nav', url: 'https://example.com/\nx' }],
    ['an empty address', { type: 'nav', url: '' }],
    ['an address over 8 KiB', { type: 'nav', url: `https://example.com/${'a'.repeat(BROWSER_URL_MAX)}` }],
    ['select with no tab_id', { type: 'tab', op: 'select' }],
    ['close with no tab_id', { type: 'tab', op: 'close' }],
    ['new with a tab_id', { type: 'tab', op: 'new', tab_id: 'ABC' }],
    ['an unknown tab op', { type: 'tab', op: 'move', tab_id: 'ABC' }],
    ['a tab_id with a slash', { type: 'tab', op: 'select', tab_id: 'a/b' }],
    ['a tab_id over 64 characters', { type: 'tab', op: 'select', tab_id: 'a'.repeat(65) }],
  ]
  it('each bound is enforced', () => {
    expect(parseFrame(input(GOOD[0])).ok).toBe(true)
    for (const [name, ev] of BAD) expect(parseFrame(input(ev)).ok, name).toBe(false)
  })
  it('the bounds sit exactly at their limits', () => {
    expect(parseFrame(input({ type: 'text', s: 'x'.repeat(BROWSER_TEXT_MAX) })).ok).toBe(true)
    expect(parseFrame(input({ type: 'nav', url: `https://example.com/${'a'.repeat(BROWSER_URL_MAX - 20)}` })).ok).toBe(
      true,
    )
    expect(parseFrame(input({ type: 'wheel', x: 0, y: 0, dx: 10_000, dy: -10_000 })).ok).toBe(true)
    expect(parseFrame(input({ type: 'key', key: 'k'.repeat(32), code: 'c'.repeat(32), mods: [], down: true })).ok).toBe(
      true,
    )
    expect(parseFrame(input({ type: 'tab', op: 'select', tab_id: 'a'.repeat(64) })).ok).toBe(true)
  })
  it('a click without mods still parses, and the new feature has its own name', () => {
    expect(parseFrame(input({ type: 'click', x: 1, y: 2, button: 'left', count: 1 })).ok).toBe(true)
    expect(BROWSER_CLICK_MODS_FEATURE).toBe('browser-click-mods/1')
  })
  it('n counts from 1: the first and a large one parse, zero does not', () => {
    const f = clone(fixtures['browser.input'])
    expect(parseFrame({ ...f, n: 1 }).ok).toBe(true)
    expect(parseFrame({ ...f, n: 1_000_000 }).ok).toBe(true)
    expect(parseFrame({ ...f, n: 0 }).ok).toBe(false)
    expect(parseFrame({ ...f, n: 1.5 }).ok).toBe(false)
  })
})

describe('browser.frame and browser.tabs', () => {
  it('a JPEG of the cap parses, one byte more does not, and the biggest frame fits the relay frame cap', () => {
    const f = clone(fixtures['browser.frame'])
    expect(BROWSER_JPEG_MAX_BYTES).toBeLessThanOrEqual(192 * 1024)
    expect(parseFrame({ ...f, jpeg: jpeg(BROWSER_JPEG_MAX_BYTES) }).ok).toBe(true)
    expect(parseFrame({ ...f, jpeg: jpeg(BROWSER_JPEG_MAX_BYTES + 1) }).ok).toBe(false)
    const biggest = {
      ...f,
      jpeg: jpeg(BROWSER_JPEG_MAX_BYTES),
      // control characters are the worst case: JSON writes each as six bytes
      url: '\u0001'.repeat(BROWSER_SHOWN_URL_MAX),
      title: '\u0001'.repeat(BROWSER_TITLE_MAX),
      seq: Number.MAX_SAFE_INTEGER,
    }
    expect(parseFrame(biggest).ok).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(biggest))).toBeLessThan(MAX_FRAME_BYTES)
  })
  it('a tab list of 64 parses, 65 does not; a shown url may be any text and a title is bounded', () => {
    const f = clone(fixtures['browser.tabs'])
    const tab = (i: number) => ({ tab_id: `t${i}`, url: 'about:blank', title: '', active: i === 0 })
    expect(parseFrame({ ...f, tabs: Array.from({ length: BROWSER_TABS_MAX }, (_, i) => tab(i)) }).ok).toBe(true)
    expect(parseFrame({ ...f, tabs: Array.from({ length: BROWSER_TABS_MAX + 1 }, (_, i) => tab(i)) }).ok).toBe(false)
    expect(parseFrame({ ...f, tabs: [] }).ok).toBe(true)
    expect(parseFrame({ ...f, tabs: [{ ...tab(0), url: 'chrome-error://chromewebdata/' }] }).ok).toBe(true)
    expect(parseFrame({ ...f, tabs: [{ ...tab(0), title: 'x'.repeat(BROWSER_TITLE_MAX) }] }).ok).toBe(true)
    expect(parseFrame({ ...f, tabs: [{ ...tab(0), title: 'x'.repeat(BROWSER_TITLE_MAX + 1) }] }).ok).toBe(false)
    expect(parseFrame({ ...f, tabs: [{ ...tab(0), url: 'x'.repeat(BROWSER_SHOWN_URL_MAX + 1) }] }).ok).toBe(false)
    expect(parseFrame({ ...f, tabs: [{ ...tab(0), extra: 1 }] }).ok).toBe(false)
    expect(parseFrame({ ...f, tabs: [{ ...tab(0), active: 'yes' }] }).ok).toBe(false)
  })
  it('browser.closed takes the four words and nothing else', () => {
    for (const w of BROWSER_CLOSED_WHY)
      expect(parseFrame({ ...clone(fixtures['browser.closed']), why: w }).ok, w).toBe(true)
    // a word a newer Mac adds still parses, read as 'ended' (the close is never lost); a non-word is refused
    const newer = parseFrame({ ...clone(fixtures['browser.closed']), why: 'crashed' })
    expect(newer.ok).toBe(true)
    if (newer.ok) expect((newer.frame as unknown as { why: string }).why).toBe('ended')
    for (const w of ['Lag', 'a'.repeat(30), '', 'two words', 7])
      expect(parseFrame({ ...clone(fixtures['browser.closed']), why: w }).ok, String(w)).toBe(false)
  })
  it('browser.open may ask to install the browser first: only the literal true, nothing else', () => {
    const open = clone(fixtures['browser.open'])
    expect('install' in open).toBe(false)
    const read = parseFrame({ ...open, install: true })
    expect(read.ok && (read.frame as unknown as { install?: boolean }).install).toBe(true)
    for (const install of [false, 'yes', 1, null])
      expect(parseFrame({ ...open, install }).ok, String(install)).toBe(false)
  })
  it('browser.closed keeps its old shape: installable_mb is refused there (an older page parses it strictly and would drop the close)', () => {
    const closed = { ...clone(fixtures['browser.closed']), why: 'refused', reason: 'Not installed.' }
    expect(parseFrame({ ...closed, installable_mb: 190 }).ok).toBe(false)
  })
  it('browser.install may carry installable_mb (the offer), a whole positive number up to 2000', () => {
    const f = clone(fixtures['browser.install'])
    expect('installable_mb' in f).toBe(false)
    for (const mb of [1, 180, 2000]) {
      const read = parseFrame({ ...f, pct: 0, installable_mb: mb })
      expect(read.ok && (read.frame as unknown as { installable_mb?: number }).installable_mb, String(mb)).toBe(mb)
    }
    for (const mb of [0, -3, 2001, 1.5, '180', null])
      expect(parseFrame({ ...f, installable_mb: mb }).ok, String(mb)).toBe(false)
  })
  it('a type an older page does not know fails to parse there (the web page then only notes it: see web protocol-parse.test.ts)', () => {
    const f = { ...clone(fixtures['browser.install']), type: 'browser.install_from_a_newer_mac' }
    expect(parseFrame(f, { direction: 'relay_to_app' }).ok).toBe(false)
  })
  it('browser.install is a whole percent from 0 to 100', () => {
    const f = clone(fixtures['browser.install'])
    for (const pct of [0, 1, 99, 100]) expect(parseFrame({ ...f, pct }).ok, String(pct)).toBe(true)
    for (const pct of [-1, 101, 50.5, '50', null]) expect(parseFrame({ ...f, pct }).ok, String(pct)).toBe(false)
  })
  it('an old browser.closed and browser.open (no new field) still parse to exactly what was sent', () => {
    for (const t of ['browser.open', 'browser.closed'] as const) {
      const r = parseFrame(fixtures[t])
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.frame).toEqual(fixtures[t])
    }
  })
  it('browser.closed may say in plain words why there is no browser, within a bound, and nothing else is added', () => {
    const closed = { ...clone(fixtures['browser.closed']), why: 'refused' }
    for (const reason of ['x', 'x'.repeat(BROWSER_REASON_MAX)]) {
      const read = parseFrame({ ...closed, reason })
      expect(read.ok && (read.frame as unknown as { reason?: string }).reason).toBe(reason)
    }
    for (const reason of ['', 'x'.repeat(BROWSER_REASON_MAX + 1), 7, null])
      expect(parseFrame({ ...closed, reason }).ok, String(reason).slice(0, 20)).toBe(false)
    expect(parseFrame({ ...closed, detail: 'x' }).ok).toBe(false)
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
  it('browser.close without a reason is valid (why is optional)', () => {
    const { why: _w, ...noWhy } = clone(fixtures['browser.close'])
    expect(parseFrame(noWhy).ok).toBe(true)
  })
})
