// A digest that cannot carry every collected event (over 200, or over the byte budget) must stamp only the rows it sent.
// The Mac's ack of that frame marks its rows delivered (and deletes passthrough ones), so a left-out row stamped with the
// frame id would be lost: never sent, yet treated as delivered.

import type { IntegrationModule } from '@talos-app/integrations'
import { newUlid } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { fakeWork, framesOf, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const NIGHT = Date.parse('2031-03-04T23:00:00Z')
const MORNING = Date.parse('2031-03-05T07:00:00Z')

type Digest = {
  id: string
  events: Array<{ id: string; title: string }>
  threads: Array<{ thread_id: string; counts: Record<string, number> }>
}

/** How many events a digest's thread counts add up to. */
const counted = (d: Digest) => d.threads.reduce((n, t) => n + Object.values(t.counts).reduce((a, b) => a + b, 0), 0)

/** A work source whose events fill every field to its limit, so a few dozen pass the digest's byte budget. */
function bigWork(): IntegrationModule {
  const base = fakeWork('slack')
  return {
    ...base,
    normalize: async (raw, conn) =>
      (await base.normalize(raw, conn)).map((e) => ({
        ...e,
        title: `${e.title} `.padEnd(200, 't'),
        summary: 's'.repeat(280),
        url: `https://example.com/${'p'.repeat(600)}`,
        actor: { name: 'a'.repeat(120) },
        dedup_key: `${e.dedup_key}:`.padEnd(300, 'd'),
      })),
  }
}

const quietWork = (
  retention: 'passthrough' | 'buffer' = 'passthrough',
  module: IntegrationModule = fakeWork('slack'),
) =>
  setup({
    modules: { slack: module },
    config: (c) => {
      c.quiet_window = { start: '22:00', end: '07:00' }
      c.timezone = 'UTC'
      c.threads.push({
        id: 'work',
        name: 'Work',
        icon: 'briefcase',
        kind: 'fixed',
        order: 5,
        notify: 'all',
        archived: false,
        created_at: '2031-01-01T00:00:00.000Z',
      })
      c.work.thread = 'work'
      c.work.enabled = ['slack']
      c.work.retention = retention
    },
  })

async function ack(s: ReturnType<typeof setup>, ref: string): Promise<void> {
  await s.f.bus.injectBridgeFrame({
    v: 1,
    type: 'ack',
    id: newUlid(),
    ts: new Date(MORNING).toISOString(),
    ref,
    stage: 'consumed',
  })
}

describe('a digest that leaves events out', () => {
  it('stamps only the rows it sent: the ack deletes exactly those, and the rest go in the next digest', async () => {
    const s = quietWork()
    const c = await s.create('slack')
    s.f.clock.set(NIGHT)
    for (let i = 0; i < 205; i++)
      await s.send('slack', c.id, c.secret, { title: `w${i}`, id: `w${i}` }, { id: `d${i}` })
    await s.drain()
    expect(s.events()).toHaveLength(205)

    s.f.clock.set(MORNING)
    await s.tick()
    const first = framesOf(s.f.bus.toBridgeLog, 'hook.digest')[0] as Digest
    const listed = first.events.filter((e) => !e.title.startsWith('+'))
    expect(listed).toHaveLength(199)
    expect(first.events.at(-1)?.title).toBe('+6 more high-priority items')
    const sentIds = new Set(listed.map((e) => e.id))
    const allIds = s.events().map((r) => r.event_id as string)
    const leftOut = allIds.filter((id) => !sentIds.has(id))
    expect(leftOut).toHaveLength(6)
    expect(counted(first)).toBe(199) // the counts cover the sent rows only: the next digest counts the other 6
    // Only the sent rows carry the frame id; the left-out ones are still pending.
    for (const r of s.events()) {
      if (sentIds.has(r.event_id as string)) expect(r.bridge_frame_id).toBe(first.id)
      else expect([r.bridge_frame_id, r.digested_at]).toEqual([null, null])
    }

    await ack(s, first.id)
    expect(s.events().map((r) => r.event_id)).toEqual(leftOut) // the ack removed exactly the 199 sent rows

    await s.tick()
    const digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest') as Digest[]
    expect(digests).toHaveLength(2)
    const second = digests[1] as Digest
    expect(second.id).not.toBe(first.id)
    expect(second.events.map((e) => e.id).sort()).toEqual([...leftOut].sort())
    expect(counted(second)).toBe(6)
    await ack(s, second.id)
    expect(s.events()).toHaveLength(0)
    await s.tick()
    expect(framesOf(s.f.bus.toBridgeLog, 'hook.digest')).toHaveLength(2) // nothing more to send
  })

  it('over the byte budget: buffered rows left out stay undelivered and come in the next digest', async () => {
    const s = quietWork('buffer', bigWork())
    const c = await s.create('slack')
    s.f.clock.set(NIGHT)
    // Every field near its limit: 150 events are under the count cap but over the 180 KB budget.
    for (let i = 0; i < 150; i++)
      await s.send('slack', c.id, c.secret, { title: `big ${i}`, id: `b${i}` }, { id: `b${i}` })
    await s.drain()
    s.f.clock.set(MORNING)
    await s.tick()
    const first = framesOf(s.f.bus.toBridgeLog, 'hook.digest')[0] as Digest
    const sentIds = new Set(first.events.filter((e) => !e.title.startsWith('+')).map((e) => e.id))
    expect(sentIds.size).toBeLessThan(150)
    expect(first.events.at(-1)?.title).toMatch(/^\+\d+ more/)
    await ack(s, first.id)
    const pending = s.events().filter((r) => !sentIds.has(r.event_id as string))
    expect(pending).toHaveLength(150 - sentIds.size)
    for (const r of pending) expect([r.delivered_at, r.digested_at, r.bridge_frame_id]).toEqual([null, null, null])
    for (const r of s.events().filter((r) => sentIds.has(r.event_id as string))) expect(r.delivered_at).not.toBeNull()

    await s.tick()
    const second = framesOf(s.f.bus.toBridgeLog, 'hook.digest')[1] as Digest
    const secondIds = second.events.filter((e) => !e.title.startsWith('+')).map((e) => e.id)
    expect(secondIds.length).toBeGreaterThan(0)
    for (const id of secondIds) expect(sentIds.has(id)).toBe(false)
    // Every row eventually goes out: keep ticking and acking until the queue is empty.
    let digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest') as Digest[]
    for (let round = 0; round < 10 && s.events().some((r) => r.digested_at === null); round++) {
      await ack(s, (digests.at(-1) as Digest).id)
      await s.tick()
      digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest') as Digest[]
    }
    const everSent = new Set(digests.flatMap((d) => d.events.map((e) => e.id)))
    for (const r of s.events()) expect(everSent.has(r.event_id as string)).toBe(true)
  })

  it('an unreadable row counts as covered: one digest carries its note, and the next tick sends no second one', async () => {
    const s = setup({
      config: (cfg) => {
        cfg.quiet_window = { start: '22:00', end: '07:00' }
        cfg.timezone = 'UTC'
      },
    })
    const c = await s.create('generic')
    s.f.clock.set(NIGHT)
    for (let i = 0; i < 3; i++) await s.send('generic', c.id, c.secret, { title: `n${i}` }, { id: `u${i}` })
    await s.drain()
    const bad = s.events()[1]?.event_id as string
    s.f.db.prepare("update hooks_events set event_enc = x'0001' where event_id = ?").run(bad)
    s.f.clock.set(MORNING)
    await s.tick()
    await s.tick()
    const digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest') as Digest[]
    expect(digests).toHaveLength(1)
    expect(digests[0]?.events.map((e) => e.title)).toEqual(['n0', 'n2', '1 item could not be read'])
    const row = s.events().find((r) => r.event_id === bad)
    expect(row?.bridge_frame_id).toBe(digests[0]?.id)
    expect(row?.digested_at).not.toBeNull()
  })

  it('does not describe deferred high-priority items as low priority', async () => {
    const s = quietWork('buffer', bigWork())
    const c = await s.create('slack')
    s.f.clock.set(NIGHT)
    for (let i = 0; i < 120; i++) {
      await s.send('slack', c.id, c.secret, { title: 'Urgent', id: String(i) }, { id: String(i) })
    }
    await s.drain()
    expect(s.events()).toHaveLength(120)
    expect(s.events().every((row) => row.priority === 'high')).toBe(true)
    s.f.clock.set(MORNING)
    await s.tick()
    expect(s.events().some((row) => row.digested_at === null)).toBe(true)
    const digest = framesOf(s.f.bus.toBridgeLog, 'hook.digest')[0] as Digest
    expect(digest.events.at(-1)?.title).not.toContain('low-priority')
  })
})
