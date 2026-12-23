// The relay reads inbox and webhook events whether a row holds plain text (event_json) or a sealed event (event_enc), and
// one row that no longer opens degrades only itself. Writing sealed rows is tested in events-sealed-at-rest.test.ts.
import { newId } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { tabItems } from '../../../web/src/features/inbox/logic.ts'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { sealEvent } from '../../src/hooks/event-seal.ts'
import { listInbox } from '../../src/hooks/inbox.ts'
import { framesOf, type Loose, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

function sample(title: string, id = newId('e'), over: Loose = {}): Loose {
  return {
    id,
    source: 'generic',
    connection: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
    kind: 'generic.event',
    title,
    summary: `${title} summary`,
    ts: new Date().toISOString(),
    thread: 'inbox',
    work: false,
    priority: 'normal',
    dedup_key: `generic:${id}`,
    ...over,
  }
}

/** A row the way a sealing build writes it: empty event_json, the event in event_enc. */
function sealedRow(s: ReturnType<typeof setup>, title: string, id = newId('e'), over: Loose = {}) {
  s.f.db
    .prepare(
      `insert into hooks_events (event_id, conn_id, integration, thread, priority, work, ts, event_json, event_enc, collected, passthrough, created_at)
       values (?, 'cn_AAAAAAAAAAAAAAAAAAAAAA', 'generic', 'inbox', 'normal', 0, ?, '', ?, ?, 0, ?)`,
    )
    .run(
      id,
      new Date().toISOString(),
      sealEvent(s.f.services, sample(title, id, over) as never),
      over.collected ? 1 : 0,
      s.f.clock.now(),
    )
  return id
}

describe('sealed rows are read', () => {
  it('a sealed row shows in the inbox and reaches the apps and the Mac', async () => {
    const s = setup()
    sealedRow(s, 'sealed one')
    expect(listInbox(s.rt, 'priority').items.map((i) => i.title)).toEqual(['sealed one'])
    await s.tick()
    expect(framesOf(s.f.bus.toBridgeLog, 'hook.event').map((f) => (f as Loose).event.title)).toEqual(['sealed one'])
    expect(framesOf(s.f.bus.toAppsLog, 'inbox.item').map((f) => (f as Loose).item.title)).toEqual(['sealed one'])
  })

  it('keeps an open priority item reachable behind snoozed rows', () => {
    const s = setup()
    const openId = sealedRow(s, 'Still needs attention')
    s.f.db.prepare("update hooks_events set ts = '2020-01-01T00:00:00Z' where event_id = ?").run(openId)
    for (let i = 0; i < 200; i++) sealedRow(s, `Deferred ${i}`)
    s.f.db
      .prepare("update hooks_events set state = 'snoozed', snooze_until = '2099-01-01T00:00:00Z' where event_id != ?")
      .run(openId)
    const reply = listInbox(s.rt, 'priority')
    expect(tabItems(reply.items, 'priority').map((item) => item.id)).toContain(openId)
    expect(reply.items.filter((item) => item.state === 'snoozed')).toHaveLength(200)
    expect(reply.counts).toEqual({ priority: 1, other: 0 })
    expect(reply.truncated).toBeUndefined()
  })
})

describe('one row that no longer opens', () => {
  it('a sealed event cannot be copied onto another event id', () => {
    const s = setup()
    const id = sealedRow(s, 'first')
    const row = s.f.db.prepare('select * from hooks_events where event_id = ?').get(id) as Loose
    s.f.db
      .prepare(
        `insert into hooks_events (event_id, conn_id, integration, thread, priority, work, ts, event_json, event_enc, collected, passthrough, created_at)
         values ('e_other', 'cn_AAAAAAAAAAAAAAAAAAAAAA', 'generic', 'inbox', 'normal', 0, ?, '', ?, 0, 0, 0)`,
      )
      .run(row.ts, row.event_enc)
    expect(listInbox(s.rt, 'priority').items.map((i) => i.title)).toEqual(['first'])
  })

  it('is reported and skipped while the inbox, the delivery and the digest of the other rows carry on', async () => {
    const s = setup()
    const bad = sealedRow(s, 'bad one')
    sealedRow(s, 'good one')
    const badNight = sealedRow(s, 'bad night', undefined, { collected: true })
    sealedRow(s, 'good night', undefined, { collected: true })
    s.f.db.prepare("update hooks_events set event_enc = x'0001' where event_id in (?, ?)").run(bad, badNight)
    expect(
      listInbox(s.rt, 'priority')
        .items.map((i) => i.title)
        .sort(),
    ).toEqual(['good night', 'good one'])
    await s.tick()
    expect(framesOf(s.f.bus.toBridgeLog, 'hook.event').map((f) => (f as Loose).event.title)).toEqual(['good one'])
    const digest = framesOf(s.f.bus.toBridgeLog, 'hook.digest')[0] as Loose
    expect(digest.events.map((e: Loose) => e.title)).toEqual(['good night', '1 item could not be read'])
    // the per-thread counts are of what the digest carries: the row that would not open is not counted as a generic event
    expect(digest.threads).toEqual([{ thread_id: 'inbox', counts: { generic: 1 } }])
  })
})
