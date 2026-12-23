import { describe, expect, it } from 'vitest'
import {
  AppToRelay,
  BridgeToRelay,
  DIRECTION_TYPES,
  type Direction,
  isFrameFor,
  OWNER_FRAME_TYPES,
  parseFrame,
  parseFrameText,
  RelayToApp,
  RelayToBridge,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()

describe('fixtures', () => {
  for (const [name, frame] of Object.entries(fixtures)) {
    it(`${name} parses`, () => {
      const res = parseFrame(frame)
      expect(res.ok, JSON.stringify(res)).toBe(true)
    })
  }

  it('owner frames round-trip through parseFrame unchanged (no defaults rewrite them)', () => {
    for (const t of OWNER_FRAME_TYPES) {
      const raw = fixtures[t] as Record<string, unknown>
      const res = parseFrame(raw)
      expect(res.ok).toBe(true)
      if (res.ok) expect(JSON.parse(JSON.stringify(res.frame))).toEqual(raw)
    }
  })

  it('owner frames reject unknown fields (strict)', () => {
    for (const t of OWNER_FRAME_TYPES) {
      const res = parseFrame({ ...(fixtures[t] as object), sneaky: 1 })
      expect(res.ok).toBe(false)
    }
  })

  it('owner frames reject a DER-length or missing osig', () => {
    const f = fixtures.message as Record<string, unknown>
    expect(parseFrame({ ...f, osig: `MEUCIQ${'A'.repeat(90)}` }).ok).toBe(false)
    const { osig: _o, ...noSig } = f
    expect(parseFrame(noSig).ok).toBe(false)
  })

  it('owner frame attachments need an explicit role (no defaults inside signed frames)', () => {
    const att: Record<string, unknown> = {
      media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T401',
      kind: 'file',
      role: 'attachment',
      mime: 'application/pdf',
      name: 'notes.pdf',
      size: 2048,
      sha256: 'ab'.repeat(32),
    }
    const f = structuredClone(fixtures.message) as { attachments: Array<Record<string, unknown>> }
    f.attachments = [att]
    expect(parseFrame(f).ok).toBe(true)
    delete att.role
    expect(parseFrame(f).ok).toBe(false)
  })

  it('allows the relay to add a top-level relay object to an owner frame', () => {
    const f = { ...fixtures.message, relay: { seq: 4182, received_at: '2026-10-28T15:32:10.311Z' } }
    expect(parseFrame(f).ok).toBe(true)
  })
})

describe('parseFrame', () => {
  it('turns an unknown type into bad_frame instead of throwing', () => {
    expect(parseFrame({ v: 1, type: 'nope', id: 'x', ts: 'y' })).toMatchObject({ ok: false, code: 'bad_frame' })
    expect(parseFrame({ v: 1, type: '__proto__' })).toMatchObject({ ok: false, code: 'bad_frame' })
    expect(parseFrame({ v: 1, type: 'toString' })).toMatchObject({ ok: false, code: 'bad_frame' })
  })
  it.each([null, 5, 'x', [], undefined])('rejects non-object %s', (v) => {
    expect(parseFrame(v)).toMatchObject({ ok: false, code: 'bad_frame' })
  })
  it('rejects a wrong protocol version', () => {
    expect(parseFrame({ ...fixtures.ping, v: 2 }).ok).toBe(false)
  })
  it('enforces direction when asked', () => {
    expect(parseFrame(fixtures['hook.event'], { direction: 'relay_to_bridge' }).ok).toBe(true)
    expect(parseFrame(fixtures['hook.event'], { direction: 'app_to_relay' })).toMatchObject({ ok: false })
  })
  it('parseFrameText enforces size limits and JSON validity', () => {
    expect(parseFrameText('{not json', { authenticated: true })).toMatchObject({ ok: false, code: 'bad_frame' })
    const big = JSON.stringify({ ...fixtures.ping, nonce: 'x'.repeat(70 * 1024) })
    expect(parseFrameText(big, { authenticated: false })).toMatchObject({ ok: false, code: 'too_large' })
    expect(parseFrameText(JSON.stringify(fixtures.ping), { authenticated: false }).ok).toBe(true)
  })
})

describe('direction unions', () => {
  const unions: Record<Direction, { safeParse: (v: unknown) => { success: boolean } }> = {
    app_to_relay: AppToRelay,
    relay_to_app: RelayToApp,
    bridge_to_relay: BridgeToRelay,
    relay_to_bridge: RelayToBridge,
  }
  for (const [dir, types] of Object.entries(DIRECTION_TYPES) as Array<[Direction, readonly string[]]>) {
    it(`${dir}: every listed type has a fixture the union accepts`, () => {
      for (const t of types) {
        const name = t === 'hello' ? (dir === 'app_to_relay' ? 'hello.app' : 'hello.bridge') : t
        const fx = fixtures[name]
        expect(fx, `fixture ${name}`).toBeDefined()
        expect(unions[dir].safeParse(fx).success, `${dir} accepts ${name}`).toBe(true)
        expect(isFrameFor(dir, { type: t })).toBe(true)
      }
    })
  }
})

describe('two-stage ack (delivered / consumed)', () => {
  it('ack accepts stage delivered, consumed or none', () => {
    const base = fixtures.ack as Record<string, unknown>
    expect(parseFrame({ ...base, stage: 'delivered' }).ok).toBe(true)
    expect(parseFrame({ ...base, stage: 'consumed' }).ok).toBe(true)
    const { stage: _s, ...noStage } = base
    expect(parseFrame(noStage).ok).toBe(true)
    expect(parseFrame({ ...base, stage: 'read' }).ok).toBe(false)
  })
  it('bridge may send ack and replay.request; apps may not', () => {
    expect(isFrameFor('bridge_to_relay', { type: 'ack' })).toBe(true)
    expect(isFrameFor('bridge_to_relay', { type: 'replay.request' })).toBe(true)
    expect(isFrameFor('app_to_relay', { type: 'replay.request' })).toBe(false)
  })
  it('replay.request needs 1..200 ulids', () => {
    const base = fixtures['replay.request'] as Record<string, unknown>
    expect(parseFrame({ ...base, ids: [] }).ok).toBe(false)
    expect(parseFrame({ ...base, ids: Array.from({ length: 201 }, () => (base.ids as string[])[0]) }).ok).toBe(false)
    expect(parseFrame({ ...base, ids: ['not-a-ulid'] }).ok).toBe(false)
  })
})

describe('original_ts on a re-signed owner frame', () => {
  it('message accepts the time the words were first written, and still refuses other unknown fields', () => {
    for (const type of ['message']) {
      const base = fixtures[type] as Record<string, unknown>
      expect(parseFrame({ ...base, original_ts: '2026-10-20T09:00:00.000Z' }).ok, type).toBe(true)
      expect(parseFrame({ ...base, original_ts: 'last week' }).ok, type).toBe(false)
      expect(parseFrame({ ...base, surprise: 1 }).ok, type).toBe(false)
    }
  })
})
