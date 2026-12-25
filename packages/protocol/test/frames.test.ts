import { describe, expect, it } from 'vitest'
import { OWNER_FRAME_TYPES, parseFrame, parseFrameText } from '../src/index.ts'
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
