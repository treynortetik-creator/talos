// The frame table (frame-table.ts) is the one place that says what each frame type may do. These tests hold it to the
// schemas and to itself: a frame with no row, a signature the table does not know about, or a rule that contradicts another
// rule is a failure here, before any relay or bridge reads it.
import { describe, expect, it } from 'vitest'
import {
  ARCHIVED_FRAME_TYPES,
  DIRECTION_TYPES,
  DURABLE_FRAME_TYPES,
  FRAME_SETS,
  FRAME_TABLE,
  type FrameRow,
  type FrameType,
  frameRow,
  OWNER_FRAME_TYPES,
  SIGNED_FRAME_TYPES,
  signedTypesInSchemas,
} from '../src/index.ts'

const rows = Object.entries(FRAME_TABLE) as Array<[FrameType, FrameRow]>

describe('frame table', () => {
  it('the frames the Mac acks as delivered and forgets are exactly these three (a new durable row must say how it is consumed)', () => {
    // The real bridge acks a frame of this set "delivered" and keeps nothing of it. A future durable relay-to-Mac row with no
    // `consume` would join it silently; this pins it, so such a row is a decision, not an accident.
    expect([...FRAME_SETS.deliveredOnly].sort()).toEqual(['config.patch', 'device.enrolled', 'device.revoked'])
  })

  it('marks as signed exactly the frames whose schema carries a signature key', () => {
    expect([...SIGNED_FRAME_TYPES].sort()).toEqual([...signedTypesInSchemas()].sort())
  })

  it('a frame type that was archived has no row, so a peer that still sends one is never "newer"', () => {
    for (const t of ARCHIVED_FRAME_TYPES) expect(frameRow(t), t).toBeUndefined()
  })

  it('an owner frame comes from an app and reaches the Mac', () => {
    for (const t of OWNER_FRAME_TYPES) {
      expect(DIRECTION_TYPES.app_to_relay, t).toContain(t)
      expect(DIRECTION_TYPES.relay_to_bridge, t).toContain(t)
    }
  })

  it('what is consumable is also stored, and goes to the Mac', () => {
    for (const [t, r] of rows) {
      if (r.consume === 'none') continue
      expect(r.durable, t).toBe(true)
      expect(r.dirs, t).toContain('relay_to_bridge')
    }
  })

  it('what is answered to the asking socket is never stored or consumed', () => {
    for (const [t, r] of rows) {
      if (r.ephemeral === null) continue
      expect(r.durable, t).toBe(false)
      expect(r.consume, t).toBe('none')
      expect(r.toApps, t).toBe(false)
    }
  })

  it('what a pairing-only socket may send comes from an app, and what it may be sent goes to one', () => {
    for (const [t, r] of rows) {
      if (r.pairing === 'in' || r.pairing === 'both') expect(r.dirs, t).toContain('app_to_relay')
      if (r.pairing === 'out' || r.pairing === 'both') expect(r.dirs, t).toContain('relay_to_app')
      if (r.toApps) expect(r.pairing === 'in', t).toBe(false)
    }
    // nothing of the owner's data: no stored frame and no owner frame is on the pairing lists
    for (const t of [...FRAME_SETS.pairingIn, ...FRAME_SETS.pairingOut]) {
      expect(FRAME_TABLE[t as FrameType].signed === 'owner', t).toBe(false)
      expect(FRAME_TABLE[t as FrameType].consume, t).toBe('none')
    }
  })

  it('a frame that is not live is left out of every set the relay and the Mac read', () => {
    expect([...FRAME_SETS.notLive]).toEqual(['session.spawn'])
    for (const set of [
      FRAME_SETS.consumable,
      FRAME_SETS.bridgeDurable,
      FRAME_SETS.ownerStored,
      FRAME_SETS.deviceChecked,
    ])
      expect(set.has('session.spawn')).toBe(false)
    expect(DURABLE_FRAME_TYPES).not.toContain('session.spawn')
  })
})
