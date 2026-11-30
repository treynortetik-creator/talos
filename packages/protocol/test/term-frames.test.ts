// The remote terminal's frames (frames-term.ts), piece 1: a read-only view of the agent's tmux pane. A stream of its own: none of
// these is durable, consumable or stored. Every schema is strict with no defaults, so a frame that parses is exactly what was
// sent. MUST_REJECT is the list of bodies each frame refuses; the control beside it is the same frame without the fault.
import { describe, expect, it } from 'vitest'
import {
  AppToRelay,
  BridgeToRelay,
  b64urlEncode,
  CONSUMABLE_FRAME_TYPES,
  DIRECTION_TYPES,
  DURABLE_FRAME_TYPES,
  isShellOpenedText,
  OWNER_FRAME_TYPES,
  parseFrame,
  RelayToApp,
  RelayToBridge,
  SHELL_OPENED_PREFIX,
  TERM_CLOSE_WHY,
  TERM_FRAME_TYPES,
  TERM_INPUT_MAX_BYTES,
  TERM_KEY_MAX_BYTES,
  TERM_OUT_MAX_BYTES,
  TERM_SHELL_FEATURE,
  TERM_SHELL_MAX,
  TERM_SHELL_RING_BYTES,
  TERM_TIERS,
  TERM_TYPE_FEATURE,
  TERM_VIEW_FEATURE,
  termBytes,
  verifyOwnerFrame,
} from '../src/index.ts'
import { loadFixtures, loadTestKey } from './helpers.ts'

const fixtures = loadFixtures()
const clone = <T>(v: T): Record<string, unknown> => structuredClone(v) as Record<string, unknown>
const bytesB64 = (n: number) => b64urlEncode(new Uint8Array(n).fill(0x41))

const OWNER = ['term.open', 'term.resume', 'term.close', 'term.input', 'term.resize'] as const
const TO_APP = ['term.opened', 'term.key', 'term.out', 'term.closed', 'term.input_ack'] as const

describe('term.* frame set', () => {
  it('the eleven frames are known, with a fixture each, and the features are named', () => {
    expect([...TERM_FRAME_TYPES].sort()).toEqual(
      [
        'term.ack',
        'term.close',
        'term.closed',
        'term.input',
        'term.input_ack',
        'term.key',
        'term.open',
        'term.opened',
        'term.out',
        'term.resize',
        'term.resume',
      ].sort(),
    )
    for (const t of TERM_FRAME_TYPES) expect(fixtures[t], `fixture ${t}`).toBeDefined()
    expect(TERM_VIEW_FEATURE).toBe('term-view/1')
    expect(TERM_TYPE_FEATURE).toBe('term-type/1')
    expect(TERM_SHELL_FEATURE).toBe('term-shell/1')
  })

  it('opening, resuming, closing and typing are owner-signed; the credit and everything the Mac sends are not', () => {
    for (const t of OWNER) expect(OWNER_FRAME_TYPES as readonly string[]).toContain(t)
    for (const t of ['term.ack', ...TO_APP]) expect(OWNER_FRAME_TYPES as readonly string[]).not.toContain(t)
  })

  it('never durable, never consumable: the stream is not on the chat path', () => {
    for (const t of TERM_FRAME_TYPES) {
      expect(DURABLE_FRAME_TYPES as readonly string[]).not.toContain(t)
      expect(CONSUMABLE_FRAME_TYPES as readonly string[]).not.toContain(t)
    }
  })

  it('each frame travels only its own ways', () => {
    const where = (t: string) =>
      Object.entries(DIRECTION_TYPES)
        .filter(([, list]) => (list as readonly string[]).includes(t))
        .map(([d]) => d)
        .sort()
    for (const t of OWNER) expect(where(t)).toEqual(['app_to_relay', 'relay_to_bridge'])
    expect(where('term.ack')).toEqual(['app_to_relay', 'relay_to_bridge'])
    for (const t of TO_APP.filter((x) => x !== 'term.closed'))
      expect(where(t)).toEqual(['bridge_to_relay', 'relay_to_app'])
    // the relay says term.closed itself, both ways: to the page for a lag, and to the Mac when the page's socket has closed
    // (it cannot sign a term.close for the owner)
    expect(where('term.closed')).toEqual(['bridge_to_relay', 'relay_to_app', 'relay_to_bridge'])
    expect(AppToRelay.safeParse(fixtures['term.out']).success).toBe(false)
    expect(RelayToApp.safeParse(fixtures['term.out']).success).toBe(true)
    expect(BridgeToRelay.safeParse(fixtures['term.out']).success).toBe(true)
    expect(RelayToBridge.safeParse(fixtures['term.open']).success).toBe(true)
  })

  it('a good frame parses to exactly what was sent: no default adds a field', () => {
    for (const t of TERM_FRAME_TYPES) {
      const r = parseFrame(fixtures[t])
      expect(r.ok, t).toBe(true)
      if (r.ok) expect(r.frame).toEqual(fixtures[t])
    }
  })

  it('the signed ones verify under the test key, and a changed byte does not', async () => {
    const key = loadTestKey()
    for (const t of OWNER) {
      expect(await verifyOwnerFrame(fixtures[t] as Record<string, unknown>, key.publicJwk), t).toBe(true)
      expect(await verifyOwnerFrame({ ...clone(fixtures[t]), term_id: 'tm_' + '0'.repeat(26) }, key.publicJwk), t).toBe(
        false,
      )
    }
  })
})

describe('term.input', () => {
  it('carries at most 1 KiB raw, and a frame at the cap parses', () => {
    expect(TERM_INPUT_MAX_BYTES).toBe(1024)
    const f = clone(fixtures['term.input'])
    expect(parseFrame({ ...f, bytes_b64: bytesB64(TERM_INPUT_MAX_BYTES) }).ok).toBe(true)
    expect(parseFrame({ ...f, bytes_b64: bytesB64(TERM_INPUT_MAX_BYTES + 1) }).ok).toBe(false)
  })
  it('n counts from 1: the first and a large one parse, zero does not', () => {
    const f = clone(fixtures['term.input'])
    expect(parseFrame({ ...f, n: 1 }).ok).toBe(true)
    expect(parseFrame({ ...f, n: 1_000_000 }).ok).toBe(true)
    expect(parseFrame({ ...f, n: 0 }).ok).toBe(false)
  })
  it("the ack is the Mac's and goes to the app only; the input goes to the Mac only", () => {
    expect(AppToRelay.safeParse(fixtures['term.input']).success).toBe(true)
    expect(RelayToBridge.safeParse(fixtures['term.input']).success).toBe(true)
    expect(RelayToApp.safeParse(fixtures['term.input']).success).toBe(false)
    expect(RelayToApp.safeParse(fixtures['term.input_ack']).success).toBe(true)
    expect(AppToRelay.safeParse(fixtures['term.input_ack']).success).toBe(false)
  })
})

describe('term bytes', () => {
  it('the caps: 16 KiB raw in a term.out, 128 KiB raw in a term.key, and a frame at the cap parses', () => {
    expect(TERM_OUT_MAX_BYTES).toBe(16 * 1024)
    expect(TERM_KEY_MAX_BYTES).toBe(128 * 1024)
    const out = clone(fixtures['term.out'])
    expect(parseFrame({ ...out, bytes_b64: bytesB64(TERM_OUT_MAX_BYTES) }).ok).toBe(true)
    const key = clone(fixtures['term.key'])
    expect(parseFrame({ ...key, bytes_b64: bytesB64(TERM_KEY_MAX_BYTES) }).ok).toBe(true)
  })

  it('termBytes decodes base64url and refuses anything else', () => {
    expect([...termBytes('QUJD')]).toEqual([0x41, 0x42, 0x43])
    expect(() => termBytes('QUJD=')).toThrow()
    expect(() => termBytes('Q')).toThrow()
  })
})

type Case = [string, (f: Record<string, unknown>) => Record<string, unknown>]
const without = (k: string): Case => [`no ${k}`, (f) => (({ [k]: _x, ...rest }) => rest)(f)]
const set = (name: string, k: string, v: unknown): Case => [name, (f) => ({ ...f, [k]: v })]

const COMMON: Case[] = [
  ['an extra field', (f) => ({ ...f, extra: 1 })],
  set('a term_id that is not tm_ + a ULID', 'term_id', 'tm_short'),
  set('a term_id of another kind', 'term_id', `ar_${'0'.repeat(26)}`),
  without('term_id'),
]
const SIGNED: Case[] = [without('osig'), without('device_id'), set('a DER-length osig', 'osig', 'A'.repeat(90))]
const BYTES: Case[] = [
  set('base64 with padding', 'bytes_b64', 'QUJD='),
  set('standard-alphabet characters', 'bytes_b64', 'QU+/'),
  set('a length that no byte count makes', 'bytes_b64', 'QUJDR'),
  set('a space inside', 'bytes_b64', 'QU JD'),
  set('bytes that are not text', 'bytes_b64', 12),
  without('bytes_b64'),
  set('a negative offset', 'at', -1),
  set('a fractional offset', 'at', 1.5),
  set('an offset that is not a number', 'at', '5'),
]
const MUST_REJECT: Record<(typeof TERM_FRAME_TYPES)[number], Case[]> = {
  'term.open': [
    ...COMMON,
    ...SIGNED,
    set('a shell open WITH a target (a shell has none)', 'tier', 'shell'),
    ['a view open with an unknown tier', (f) => ({ ...f, tier: 'root' })],
    ['a type open without a target', (f) => (({ target: _t, ...rest }) => ({ ...rest, tier: 'type' }))(f)],
    set('a wrong-case tier', 'tier', 'View'),
    without('tier'),
    set('a target that is neither main nor a thread id', 'target', 'Not A Thread'),
    set('an empty target', 'target', ''),
    set('a path as a target', 'target', '../shell'),
    without('target'),
    set('zero columns', 'cols', 0),
    set('absurd rows', 'rows', 100000),
    set('fractional columns', 'cols', 80.5),
    without('rows'),
  ],
  'term.resume': [
    ...COMMON,
    ...SIGNED,
    set('a negative offset', 'from', -5),
    set('a fractional offset', 'from', 0.5),
    without('from'),
    set('an offset past the safe integers', 'from', Number.MAX_SAFE_INTEGER + 2),
  ],
  'term.close': [...COMMON, ...SIGNED],
  'term.resize': [
    ...COMMON,
    ...SIGNED,
    set('zero columns', 'cols', 0),
    set('absurd rows', 'rows', 100000),
    set('fractional rows', 'rows', 24.5),
    set('columns as a string', 'cols', '80'),
    without('cols'),
    without('rows'),
  ],
  'term.ack': [
    ...COMMON,
    set('a negative credit', 'upto', -1),
    set('an offset that is not a number', 'upto', 'a lot'),
    without('upto'),
    [
      'a signature on the credit (it is unsigned)',
      (f) => ({ ...f, osig: 'A'.repeat(86), device_id: 'd_aaaaaaaaaaaaaaaaaaaa' }),
    ],
  ],
  'term.input': [
    ...COMMON,
    ...SIGNED,
    set('n = 0', 'n', 0),
    set('a negative n', 'n', -1),
    set('a non-integer n', 'n', 1.5),
    set('n as a string', 'n', '1'),
    set('n past the safe integers', 'n', Number.MAX_SAFE_INTEGER + 2),
    without('n'),
    ['one byte over 1 KiB', (f) => ({ ...f, bytes_b64: bytesB64(TERM_INPUT_MAX_BYTES + 1) })],
    ['a 4 KiB body', (f) => ({ ...f, bytes_b64: bytesB64(4096) })],
    set('base64 with padding', 'bytes_b64', 'QUJD='),
    set('standard-alphabet characters', 'bytes_b64', 'QU+/'),
    set('a length that no byte count makes', 'bytes_b64', 'QUJDR'),
    set('a space inside', 'bytes_b64', 'QU JD'),
    set('an empty body', 'bytes_b64', ''),
    set('bytes that are not text', 'bytes_b64', 12),
    without('bytes_b64'),
    ['an extra field (a tier)', (f) => ({ ...f, tier: 'type' })],
  ],
  'term.input_ack': [
    ...COMMON,
    set('n = 0 is not an ack of anything but the start: a negative one is refused', 'n', -1),
    set('a non-integer n', 'n', 0.5),
    set('n as a string', 'n', '3'),
    without('n'),
    [
      'a signature on the ack (it is unsigned)',
      (f) => ({ ...f, osig: 'A'.repeat(86), device_id: 'd_aaaaaaaaaaaaaaaaaaaa' }),
    ],
  ],
  'term.opened': [
    ...COMMON,
    set('a tier that is not one of ours', 'tier', 'root'),
    set('a wrong-case tier', 'tier', 'Type'),
    set('zero columns', 'cols', 0),
    set('an idle time of zero', 'idle_s', 0),
    set('a max time that is not a number', 'max_s', 'forever'),
    without('max_s'),
  ],
  'term.key': [
    ...COMMON,
    ...BYTES,
    ['one byte over 128 KiB', (f) => ({ ...f, bytes_b64: bytesB64(TERM_KEY_MAX_BYTES + 1) })],
  ],
  'term.out': [
    ...COMMON,
    ...BYTES,
    ['one byte over 16 KiB', (f) => ({ ...f, bytes_b64: bytesB64(TERM_OUT_MAX_BYTES + 1) })],
    ['a 20 KiB body', (f) => ({ ...f, bytes_b64: bytesB64(20 * 1024) })],
  ],
  'term.closed': [
    ...COMMON,
    set('a reason that is not a word', 'why', 'Idle Timeout!'),
    set('an empty reason', 'why', ''),
    set('an enormous reason', 'why', 'x'.repeat(200)),
    without('why'),
  ],
}

describe('MUST_REJECT: every term.* frame refuses what it must', () => {
  for (const t of TERM_FRAME_TYPES) {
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

  it('a term.out cannot carry a keyframe size, and a term.key can carry a term.out one', () => {
    const big = { ...clone(fixtures['term.out']), bytes_b64: bytesB64(TERM_OUT_MAX_BYTES + 1) }
    expect(parseFrame(big).ok).toBe(false)
    expect(parseFrame({ ...clone(fixtures['term.key']), bytes_b64: bytesB64(TERM_OUT_MAX_BYTES + 1) }).ok).toBe(true)
  })

  it("tier 'type' is allowed on a term.open and a term.opened, and so is 'shell' (a shell open has NO target)", () => {
    for (const t of ['term.open', 'term.opened'] as const) {
      const f = clone(fixtures[t])
      expect(parseFrame({ ...f, tier: 'type' }).ok, `${t} type`).toBe(true)
    }
    expect(parseFrame({ ...clone(fixtures['term.opened']), tier: 'shell' }).ok).toBe(true)
    const { target: _t, ...noTarget } = clone(fixtures['term.open'])
    expect(parseFrame({ ...noTarget, tier: 'shell' }).ok, 'shell open without a target').toBe(true)
    expect(parseFrame({ ...clone(fixtures['term.open']), tier: 'shell' }).ok, 'shell open with a target').toBe(false)
    expect(parseFrame({ ...noTarget, tier: 'view' }).ok, 'view open without a target').toBe(false)
    expect(parseFrame({ ...noTarget, tier: 'type' }).ok, 'type open without a target').toBe(false)
    expect(parseFrame({ ...noTarget, tier: 'shell', target: null }).ok, 'a null target').toBe(false)
  })

  it('the shell numbers and words: one per account, a 512 KiB ring, the three new close words', () => {
    expect(TERM_TIERS).toEqual(['view', 'type', 'shell'])
    expect(TERM_SHELL_MAX).toBe(1)
    expect(TERM_SHELL_RING_BYTES).toBe(512 * 1024)
    for (const w of ['no_mac_app', 'closed_at_mac', 'refused', 'open_timeout'])
      expect(TERM_CLOSE_WHY as readonly string[]).toContain(w)
    for (const w of TERM_CLOSE_WHY) expect(parseFrame({ ...clone(fixtures['term.closed']), why: w }).ok, w).toBe(true)
  })

  it('term.resize is owner-signed, goes to the Mac only, and is never durable', () => {
    expect(AppToRelay.safeParse(fixtures['term.resize']).success).toBe(true)
    expect(RelayToBridge.safeParse(fixtures['term.resize']).success).toBe(true)
    expect(RelayToApp.safeParse(fixtures['term.resize']).success).toBe(false)
    expect(BridgeToRelay.safeParse(fixtures['term.resize']).success).toBe(false)
  })

  it('target may be main or a thread id', () => {
    const open = clone(fixtures['term.open'])
    for (const target of ['main', 'release_notes', 'inbox'])
      expect(parseFrame({ ...open, target }).ok, target).toBe(true)
  })
})

describe("reply.shell_opened (the bridge's notice that a shell was opened)", () => {
  const reply = () => ({
    v: 1,
    id: '01HXTEST0000000000000000AA',
    ts: '2026-11-28T12:00:00.000Z',
    type: 'reply',
    message: {
      id: 'm_01HXTEST00000000000000000A',
      thread_id: 'general',
      author: 'system',
      kind: 'text',
      text: `${SHELL_OPENED_PREFIX}Test Phone.`,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-11-28T12:00:00.000Z',
    },
  })
  it("carries only the opener's device id; anything else in it is refused", () => {
    expect(parseFrame({ ...reply(), shell_opened: { device_id: 'd_aaaaaaaaaaaaaaaaaaaa' } }).ok).toBe(true)
    for (const bad of [
      {},
      { device_id: 'nope' },
      { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', extra: 1 },
      true,
      'd_aaaaaaaaaaaaaaaaaaaa',
    ])
      expect(parseFrame({ ...reply(), shell_opened: bad }).ok, JSON.stringify(bad)).toBe(false)
  })
  it('isShellOpenedText accepts exactly the one-line fixed notice', () => {
    expect(isShellOpenedText(`${SHELL_OPENED_PREFIX}Test Phone.`)).toBe(true)
    for (const no of [
      '',
      'A shell on your Mac was opened from',
      `${SHELL_OPENED_PREFIX}Phone`,
      `${SHELL_OPENED_PREFIX}Ph\none.`,
      `${SHELL_OPENED_PREFIX}${'x'.repeat(100)}.`,
      `x${SHELL_OPENED_PREFIX}Phone.`,
    ])
      expect(isShellOpenedText(no), no).toBe(false)
  })
})
