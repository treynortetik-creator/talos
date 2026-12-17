import { describe, expect, it } from 'vitest'
import { collapseLine } from '../../src/features/cards/logic.ts'
import { makeCard } from './helpers.tsx'

const at = '2026-10-28T08:41:00.000Z'
const res = (action: string) => ({ action, at, edited: false, payload_hash: 'sha256:x' })
const o = { agent: 'Talos', nowMs: Date.parse(at) + 60_000 }

describe('a resolved card names what its tapped button said (#1623)', () => {
  it('a publish card whose button saves a file reads Saved, never Published', () => {
    const card = makeCard({
      kind: 'publish',
      primary_label: 'Save file',
      state: 'done',
      resolution: res('primary'),
      result: { ok: true, text: 'ok', at },
    })
    expect(collapseLine(card, o)).toMatch(/^✓ Saved/)
  })
  it('the edited save reads Saved too', () => {
    const card = makeCard({
      kind: 'publish',
      primary_label: 'Save file edited',
      state: 'done',
      resolution: { ...res('primary'), edited: true },
      result: { ok: true, text: 'ok', at },
    })
    expect(collapseLine(card, o)).toMatch(/^✓ Saved/)
  })
  it('a card whose button said Publish still reads Published', () => {
    const card = makeCard({
      kind: 'publish',
      primary_label: 'Publish',
      state: 'done',
      resolution: res('primary'),
      result: { ok: true, text: 'ok', at },
    })
    expect(collapseLine(card, o)).toMatch(/^✓ Published/)
  })
  it('a card cancelled with a Cancel button reads Cancelled, not Killed', () => {
    const card = makeCard({ kill_label: 'Cancel', state: 'resolved', resolution: res('kill') })
    expect(collapseLine(card, o)).toMatch(/^✕ Cancelled/)
  })
  it('a card killed with a Kill button still reads Killed', () => {
    const card = makeCard({ kill_label: 'Kill draft', state: 'resolved', resolution: res('kill') })
    expect(collapseLine(card, o)).toMatch(/^✕ Killed/)
  })
})
