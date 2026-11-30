import { describe, expect, it } from 'vitest'
import { SLOT_SPECS } from '../../src/features/look/jarSpec.ts'
import { fnv1a, HANDLE_ANGLES_DEG, SLOT_COUNT, slotAt, slotFor, underHandle } from '../../src/features/look/slots.ts'

describe('thread to slot', () => {
  it('hashes with FNV-1a (published test vectors)', () => {
    expect(fnv1a('')).toBe(0x811c9dc5)
    expect(fnv1a('a')).toBe(0xe40c292c)
    expect(fnv1a('foobar')).toBe(0xbf9cf968)
  })

  it('gives the same slot for the same id every time, one of 12', () => {
    for (const id of ['alpha', 'beta', 'general', 'a-very-long-thread-id-0123456789', 'ünïcode']) {
      const s = slotFor(id)
      expect(slotFor(id)).toEqual(s)
      expect(s.index).toBeGreaterThanOrEqual(0)
      expect(s.index).toBeLessThan(SLOT_COUNT)
      expect(s.index).toBe(fnv1a(id) % SLOT_COUNT)
    }
  })

  it('reaches all 12 slots across many ids', () => {
    const seen = new Set<number>()
    for (let i = 0; i < 600; i++) seen.add(slotFor(`thread-${i}`).index)
    expect(seen.size).toBe(SLOT_COUNT)
  })

  it('names slots as the jar does: lower, main, upper, 1 to 4', () => {
    expect(slotAt(0).id).toBe('lower-1')
    expect(slotAt(5).id).toBe('main-2')
    expect(slotAt(11).id).toBe('upper-4')
  })

  it('never puts a panel under a handle', () => {
    for (let i = 0; i < SLOT_COUNT; i++) {
      const s = slotAt(i)
      const spec = SLOT_SPECS[i]
      const halfDeg = (spec.panelW / spec.radius / 2) * (180 / Math.PI)
      expect(underHandle(s.angleDeg, halfDeg + 5), s.id).toBe(false)
      for (const h of HANDLE_ANGLES_DEG)
        expect(Math.abs(((s.angleDeg - h + 540) % 360) - 180)).toBeGreaterThanOrEqual(45)
    }
  })

  it('does see a panel that would sit on a handle', () => {
    expect(underHandle(10, 25)).toBe(true)
    expect(underHandle(185, 25)).toBe(true)
  })
})
