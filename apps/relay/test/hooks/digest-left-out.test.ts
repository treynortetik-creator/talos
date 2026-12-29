import type { IntegrationModule } from '@talos-app/integrations'
import { newUlid } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { Store } from '../../src/core/store.ts'
import { fakeWork, framesOf, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const NIGHT = Date.parse('2031-03-04T23:00:00Z')
const MORNING = Date.parse('2031-03-05T07:00:00Z')

type Digest = {
  id: string
  events: Array<{ id: string; title: string }>
}

/** A work source whose events fill every field to its limit, so a few dozen pass the digest's byte budget. */
function bigWork(): IntegrationModule {
  const base = fakeWork('slack')
  return {
    ...base,
    normalize: async (raw, conn) =>
      (await base.normalize(raw, conn)).map((e) => ({
        ...e,
        title: `${e.title} `.padEnd(200, 't'),
        body: 'private body',
        summary: 's'.repeat(280),
        url: `https://example.com/${'p'.repeat(600)}`,
        actor: { name: 'a'.repeat(120) },
        dedup_key: `${e.dedup_key}:`.padEnd(300, 'd'),
      })),
  }
}

const quietWork = (retention: 'passthrough' | 'buffer' = 'passthrough', module = fakeWork('slack')) =>
  setup({
    modules: { slack: module },
    config: (c) => {
      c.quiet_window = { start: '22:00', end: '07:00' }
      c.timezone = 'UTC'
      c.work.thread = 'general'
      c.work.enabled = ['slack']
      c.work.retention = retention
    },
  })

async function ack(s: ReturnType<typeof setup>, ref: string): Promise<void> {
  await s.f.bus.injectBridgeFrame({ v: 1, type: 'ack', id: newUlid(), ts: s.f.clock.iso(), ref, stage: 'consumed' })
}

it.each(['ack', 'old stamp'])('retries a failed digest cleanup with missing and wrong keys (%s)', async (mode) => {
  const s = quietWork()
  const { db, clock, bus, services } = s.f
  const work = await s.create('slack')
  const inbox = await s.create('slack', { thread: 'inbox' })
  clock.set(NIGHT)
  for (let i = 0; i < 100; i++) {
    const c = i % 2 ? work : inbox
    await s.send('slack', c.id, c.secret, { id: String(i) })
  }
  await s.drain()
  const store = new Store(db, services.crypto, clock)
  for (const { frame, opts } of bus.toAppsLog) {
    const { once } = opts as { once: string }
    store.remember(once, store.appendEvent({ frame, audience: 'app' }).relay.seq)
  }
  expect(s.count('core_events')).toBe(150)
  const other = [
    { type: 'inbox.item', id: newUlid(), item: { id: 'other' } },
    { type: 'message.stored', id: newUlid(), message: { event_id: 'other' } },
  ].map((frame) => store.appendEvent({ frame, audience: 'app' }).relay.seq)
  db.exec('delete from core_dedup where key in (select min(key) from core_dedup group by substr(key,1,3))')
  db.prepare("update core_dedup set seq = ? where key = (select max(key) from core_dedup where key glob 'hm:*')").run(
    other[1],
  )
  clock.set(MORNING)
  await s.tick()
  const [digest] = framesOf(bus.toBridgeLog, 'hook.digest')
  expect(digest?.events).toHaveLength(100)
  db.exec(`create trigger fail before delete on core_events when (select count(*) from core_events) = 150
    begin select raise(abort, 'third deletion'); end`)
  if (mode === 'old stamp') db.prepare('update hooks_events set delivered_at = ?').run(clock.now())
  await expect(mode === 'ack' ? ack(s, digest?.id) : s.tick()).rejects.toThrow('third deletion')
  expect(s.count('core_events')).toBe(152)
  expect(s.count('hooks_events')).toBe(100)
  expect(s.count('hooks_events where delivered_at is null')).toBe(mode === 'ack' ? 100 : 0)
  expect(s.count("hooks_inbound where raw_enc != x''")).toBe(100)
  if (mode === 'ack') {
    db.exec(`update hooks_events set bridge_frame_id = 'later'
        where rowid = (select min(rowid) from hooks_events where thread = 'inbox');
      insert into hooks_dedup select 'ack:later', seen_at, expires_at from hooks_dedup where key glob 'ack:*';
      update hooks_events set created_at = 0, bridge_frame_id = 'expired'
        where rowid = (select max(rowid) from hooks_events where thread = 'inbox')`)
    expect(await s.tick().catch((err) => [err.message, s.count('hooks_events')])).toEqual(['third deletion', 98])
  }
  db.exec('drop trigger fail')
  const decrypt = vi.spyOn(services.crypto, 'decrypt')
  await s.tick()
  expect(decrypt.mock.calls.length).toBeLessThan(1000)
  expect(db.prepare('select seq from core_events order by seq').pluck().all()).toEqual(other)
  expect(s.count('hooks_events')).toBe(0)
  expect(s.count("hooks_inbound where raw_enc != x''")).toBe(0)
})

describe('a digest that leaves events out', () => {
  it('stamps only the rows it sent: the ack deletes exactly those, and the rest go in the next digest', async () => {
    const s = quietWork('passthrough', {
      ...fakeWork(),
      normalize: async (raw, conn) =>
        (await fakeWork().normalize(raw, conn)).map((e) => ({ ...e, body: 'private body' })),
    })
    const c = await s.create('slack')
    s.f.clock.set(NIGHT)
    for (let i = 0; i < 205; i++)
      await s.send('slack', c.id, c.secret, { title: `w${i}`, id: `w${i}` }, { id: `d${i}` })
    await s.drain()
    expect(s.events()).toHaveLength(205)

    s.f.clock.set(MORNING)
    await s.tick()
    const first = framesOf(s.f.bus.toBridgeLog, 'hook.digest')[0] as Digest
    expect(first.events[0]).toMatchObject({ body: 'private body' })
    const listed = first.events.filter((e) => !e.title.startsWith('+'))
    expect(listed).toHaveLength(199)
    const sentIds = new Set(listed.map((e) => e.id))
    const allIds = s.events().map((r) => r.event_id as string)
    const leftOut = allIds.filter((id) => !sentIds.has(id))
    expect(leftOut).toHaveLength(6)
    await ack(s, first.id)
    expect(s.events().map((r) => r.event_id)).toEqual(leftOut) // the ack removed exactly the 199 sent rows

    await s.tick()
    const digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest') as Digest[]
    expect(digests).toHaveLength(2)
    const second = digests[1] as Digest
    expect(second.events.map((e) => e.id).sort()).toEqual([...leftOut].sort())
    await ack(s, second.id)
    expect(s.events()).toHaveLength(0)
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
    expect(first.events[0]).not.toHaveProperty('body')
    expect(sentIds.size).toBeLessThan(150)
    await ack(s, first.id)
    const pending = s.events().filter((r) => !sentIds.has(r.event_id as string))
    expect(pending).toHaveLength(150 - sentIds.size)
    for (const r of pending) expect([r.delivered_at, r.digested_at, r.bridge_frame_id]).toEqual([null, null, null])
    let digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest') as Digest[]
    for (let round = 0; round < 10 && s.events().some((r) => r.digested_at === null); round++) {
      await ack(s, (digests.at(-1) as Digest).id)
      await s.tick()
      digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest') as Digest[]
    }
    const everSent = new Set(digests.flatMap((d) => d.events.map((e) => e.id)))
    for (const r of s.events()) expect(everSent.has(r.event_id as string)).toBe(true)
  })
})
