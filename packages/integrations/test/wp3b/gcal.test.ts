import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { renderGcalScript } from '../../src/gcal/apps-script.ts'
import { getIntegration } from '../../src/index.ts'
import { newWebhookSecret, verifyStandard } from '../../src/standard-webhooks.ts'
import { conn, fixture, NOW, raw, stable } from '../wp3/helpers.ts'
import { type FakeEvent, makeCalendarGas } from './gcal-fake.ts'

const gcal = getIntegration('gcal')
const VARS = {
  hookUrl: 'https://relay.example.com/hook/gcal/cn_aaaaaaaaaaaaaaaaaaaaaa',
  claimCode: 'cc_abcdefghijklmnopqrstuv',
}
const H = 3_600_000
const mk = (i: number, over: Partial<FakeEvent> = {}): FakeEvent => ({
  id: `uid${i}@example.com`,
  title: `Event ${i}`,
  start: Date.now() + (i + 1) * H,
  end: Date.now() + (i + 2) * H,
  ...over,
})

function setup(events: () => FakeEvent[], script = renderGcalScript(VARS), maxProp?: number) {
  const secret = newWebhookSecret()
  const g = makeCalendarGas({ script, events, props: { TALOS_SECRET: secret }, ...(maxProp ? { maxProp } : {}) })
  g.run('run_(true)') // what install() does after the claim: record state silently
  return { g, secret }
}

describe('gcal Apps Script (run_ port, spec 7.6)', () => {
  it('renders with a claim code and no live secret, and escapes values', () => {
    const s = renderGcalScript(VARS)
    expect(s).toContain("CLAIM_CODE: 'cc_abcdefghijklmnopqrstuv'")
    expect(s).not.toContain('whsec_')
    expect(s).not.toContain('{{')
    expect(() => renderGcalScript({ ...VARS, claimCode: 'x' })).toThrow()
    expect(() => renderGcalScript({ ...VARS, hookUrl: 'javascript:alert(1)' })).toThrow()
  })
  it('prompts for the Calendar service before using the one-time claim code', () => {
    const g = makeCalendarGas({ script: renderGcalScript(VARS), events: () => [] })
    g.run('delete globalThis.Calendar')
    expect(() => g.run('install()')).toThrow('Google Calendar API')
    expect(g.props.has('TALOS_SECRET')).toBe(false)
  })
  it('install claims, then sync posts nothing for an unchanged calendar', () => {
    const evs = [mk(0), mk(1)]
    const g = makeCalendarGas({ script: renderGcalScript(VARS), events: () => evs })
    g.run('install()')
    expect(g.props.get('TALOS_SECRET')).toBe('whsec_x')
    g.run('sync()')
    expect(g.posted).toHaveLength(0)
  })
  it('posts a changed event, signed over the exact bytes, when called as a trigger with an event object (H10)', () => {
    const evs = [mk(0), mk(1)]
    const { g, secret } = setup(() => evs)
    evs[1] = { ...(evs[1] as FakeEvent), title: 'Event 1 (renamed)' }
    g.run("sync({triggerUid:'x'})")
    expect(g.posted).toHaveLength(1)
    const p = g.posted[0] as (typeof g.posted)[number]
    const items = JSON.parse(p.body).items
    expect(items).toHaveLength(1)
    expect(items[0].change).toBe('changed')
    const r = verifyStandard(
      { headers: p.headers, rawBody: new TextEncoder().encode(p.body), url: p.url, now: Date.now() },
      { secrets: [secret] },
    )
    expect(r.ok).toBe(true)
  })
  it('keeps the old state when the post fails, so the change is sent again; saves it after a 2xx', async () => {
    const evs = [mk(0), mk(1)]
    let status = 500
    const secret = newWebhookSecret()
    const g = makeCalendarGas({
      script: renderGcalScript(VARS),
      events: () => evs,
      props: { TALOS_SECRET: secret },
      hookStatus: () => status,
    })
    g.run('run_(true)')
    const saved = g.props.get('TALOS_STATE')
    evs[1] = { ...(evs[1] as FakeEvent), title: 'Event 1 (renamed)' }
    g.run('sync()')
    expect(g.posted).toHaveLength(1)
    expect(g.props.get('TALOS_STATE')).toBe(saved)
    g.run('sync()') // the failed change is retried
    expect(g.posted).toHaveLength(2)
    status = 200
    g.run('sync()')
    expect(g.posted).toHaveLength(3)
    const keys = await Promise.all(
      g.posted.map(async (post, i) => {
        const [event] = await gcal.normalize(
          raw(post.body, post.headers, NOW + i * 1000),
          conn({ integration: 'gcal' }),
        )
        return event!.dedup_key
      }),
    )
    expect(new Set(keys).size).toBe(1)
    expect(g.props.get('TALOS_STATE')).not.toBe(saved)
    g.run('sync()')
    expect(g.posted).toHaveLength(3)
  })
  it('an invite is only reported while the status is INVITED; a starting item is sent once', () => {
    const evs = [mk(0)]
    const { g } = setup(() => evs)
    evs.push(mk(1, { status: 'INVITED' }), mk(2, { status: 'YES' }))
    evs.push({ ...mk(3), start: Date.now() + 10 * 60_000, end: Date.now() + 40 * 60_000 })
    g.run('sync()')
    const first = g.posted.flatMap((p) => JSON.parse(p.body).items.map((i: { change: string }) => i.change)).sort()
    expect(first).toEqual(['invite', 'starting'])
    g.run('sync()')
    expect(g.posted).toHaveLength(1) // nothing new the second time
  })
  it('a recurring event: 3 instances share an iCalUID but get distinct keys; a moved one is not a duplicate invite', () => {
    const evs = [0, 1, 2].map((i) => ({ ...mk(i), id: 'series@example.com', title: 'Weekly' }))
    const { g } = setup(() => evs)
    const keys = Object.keys(JSON.parse(g.props.get('TALOS_STATE') as string))
    expect(new Set(keys).size).toBe(3)
    evs[1] = {
      ...(evs[1] as FakeEvent),
      start: (evs[1] as FakeEvent).start + 24 * H,
      end: (evs[1] as FakeEvent).end + 24 * H,
    }
    g.run('sync()')
    const items = g.posted.flatMap((p) => JSON.parse(p.body).items as Array<{ change: string }>)
    // The key includes the start, so the moved instance has a new key and its old slot vanished: the same event, so one
    // change (RELAY-10), never a cancellation, a duplicate or an invented invite.
    expect(items.map((i) => i.change)).toEqual(['changed'])
  })
  // RELAY-10: a rescheduled accepted meeting read as cancelled (its key holds its start, so the old key vanished)
  it('a rescheduled meeting is one change, naming its old key; never a cancellation', () => {
    const evs = [mk(0, { status: 'YES' }), mk(1)]
    const { g } = setup(() => evs)
    const before = Object.keys(JSON.parse(g.props.get('TALOS_STATE') as string))
    evs[0] = {
      ...(evs[0] as FakeEvent),
      start: (evs[0] as FakeEvent).start + 3 * H,
      end: (evs[0] as FakeEvent).end + 3 * H,
    }
    g.run('sync()')
    const items = g.posted.flatMap(
      (p) => JSON.parse(p.body).items as Array<{ change: string; event_id?: string; previous_key?: string }>,
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ change: 'changed', event_id: 'uid0@example.com' })
    expect(before).toContain(items[0]?.previous_key)
    // an invite still waiting for an answer, moved: a change too, not a second invite
    const inv = [mk(0, { status: 'INVITED' })]
    const s2 = setup(() => inv)
    inv[0] = { ...(inv[0] as FakeEvent), start: (inv[0] as FakeEvent).start + H, end: (inv[0] as FakeEvent).end + H }
    s2.g.run('sync()')
    expect(s2.g.posted.flatMap((p) => JSON.parse(p.body).items.map((i: { change: string }) => i.change))).toEqual([
      'changed',
    ])
    // a new event and a cancelled one with different ids are still an invite and a cancellation
    const two = [mk(0)]
    const s3 = setup(() => two)
    two[0] = mk(5, { status: 'INVITED' })
    s3.g.run('sync()')
    expect(
      s3.g.posted.flatMap((p) => JSON.parse(p.body).items.map((i: { change: string }) => i.change)).sort(),
    ).toEqual(['cancelled', 'invite'])
  })
  it('an event that disappears inside the window is cancelled', () => {
    const evs = [mk(0), mk(1)]
    const { g } = setup(() => evs)
    evs.pop()
    g.run('sync()')
    const items = g.posted.flatMap((p) => JSON.parse(p.body).items as Array<{ change: string }>)
    expect(items.map((i) => i.change)).toEqual(['cancelled'])
  })
  // P5-B1: install records state silently, and it also marked the "starting" reminder as sent, so an event starting soon
  // after install never got one.
  it('an event starting within 15 minutes of install still gets its starting reminder on the next sync', () => {
    const evs = [{ ...mk(0), start: Date.now() + 10 * 60_000, end: Date.now() + 40 * 60_000 }]
    const { g } = setup(() => evs) // install: run_(true), nothing is posted
    expect(g.posted).toHaveLength(0)
    g.run('sync()')
    const items = g.posted.flatMap((p) => JSON.parse(p.body).items as Array<{ change: string }>)
    expect(items.map((i) => i.change)).toEqual(['starting'])
    g.run('sync()')
    expect(g.posted).toHaveLength(1) // still sent once
  })
  // P5-B2: a moved event that left the 14-day look-ahead read as cancelled.
  it('an event moved beyond the look-ahead window is not reported cancelled', () => {
    const D = 24 * H
    const evs = [mk(0), { ...mk(1), start: Date.now() + 5 * D, end: Date.now() + 5 * D + H }]
    const { g } = setup(() => evs)
    const moved = evs[1] as FakeEvent
    evs[1] = { ...moved, start: Date.now() + 20 * D, end: Date.now() + 20 * D + H }
    g.run('sync()')
    const items = g.posted.flatMap((p) => JSON.parse(p.body).items as Array<{ change: string; event_id?: string }>)
    expect(items.map((i) => i.change)).not.toContain('cancelled')
    expect(items).toEqual([expect.objectContaining({ change: 'changed', event_id: moved.id })])
  })
  it('an event deleted from a calendar that also holds a far event of another id is still cancelled', () => {
    const D = 24 * H
    const evs = [mk(0), { ...mk(1), start: Date.now() + 5 * D, end: Date.now() + 5 * D + H }]
    const { g } = setup(() => evs)
    evs[1] = mk(7, { start: Date.now() + 20 * D, end: Date.now() + 20 * D + H }) // different id, far away
    g.run('sync()')
    const items = g.posted.flatMap((p) => JSON.parse(p.body).items as Array<{ change: string }>)
    expect(items.map((i) => i.change)).toEqual(['cancelled'])
  })
  // P5-B review fixes
  const D = 24 * H
  const changes = (g: { posted: Array<{ body: string }> }) =>
    g.posted.flatMap(
      (p) => JSON.parse(p.body).items as Array<{ change: string; event_key?: string; event_id?: string }>,
    )
  it('cancelling one occurrence of a weekly series says cancelled, even with later instances beyond the window', () => {
    const t0 = Date.now()
    const series = (days: number[]) =>
      days.map((d) => ({
        ...mk(0),
        id: 'weekly@example.com',
        title: 'Weekly',
        instanceId: `weekly_${d}`,
        recurring: true,
        start: t0 + d * D,
        end: t0 + d * D + H,
      }))
    for (const days of [
      [1, 8, 15],
      [1, 15, 22],
    ]) {
      let evs = series(days)
      const { g } = setup(() => evs)
      evs = series(days).slice(1) // the first occurrence is cancelled
      g.run('sync()')
      expect(changes(g).map((i) => i.change)).toEqual(['cancelled'])
    }
  })
  it('a move past the 80th far event is still a move, not a cancellation', () => {
    const others = Array.from({ length: 100 }, (_, i) =>
      mk(100 + i, { start: Date.now() + (15 + i) * D, end: Date.now() + (15 + i) * D + H }),
    )
    const evs = [mk(0), { ...mk(1), start: Date.now() + 5 * D, end: Date.now() + 5 * D + H }, ...others]
    const { g } = setup(() => evs)
    const moved = evs[1] as FakeEvent
    evs[1] = { ...moved, start: Date.now() + 200 * D, end: Date.now() + 200 * D + H }
    g.run('sync()')
    expect(changes(g)).toEqual([expect.objectContaining({ change: 'changed', event_id: moved.id })])
  })
  it('an event moved into the stretch the 80-event cap cut off is a move, not a cancellation', () => {
    const evs = Array.from({ length: 100 }, (_, i) => mk(i))
    const { g } = setup(() => evs)
    const moved = evs[0] as FakeEvent // inside the first 80, so it is in the saved state
    evs[0] = { ...moved, start: Date.now() + 10 * D, end: Date.now() + 10 * D + H } // after the 80th, still inside 14 days
    g.run('sync()')
    expect(changes(g).map((i) => i.change)).not.toContain('cancelled')
    expect(changes(g)).toEqual([expect.objectContaining({ change: 'changed', event_id: moved.id })])
  })
  it('a calendar full of daily series: a cancelled one-off is still reported cancelled, a moved one still moved', () => {
    const series = Array.from({ length: 10 }, (_, n) =>
      Array.from({ length: 400 }, (_, d) => ({
        ...mk(0),
        id: `daily${n}@example.com`,
        title: `Daily ${n}`,
        start: Date.now() + d * D + (30 + n) * 60_000,
        end: Date.now() + d * D + (31 + n) * 60_000,
        recurring: true,
      })),
    ).flat()
    const oneOff = mk(900, { start: Date.now() + 3 * H + 7, end: Date.now() + 4 * H })
    const moveMe = mk(901, { start: Date.now() + 5 * H + 7, end: Date.now() + 6 * H })
    let evs: FakeEvent[] = [...series, oneOff, moveMe]
    const { g } = setup(() => evs, renderGcalScript(VARS).replace('MAX_EVENTS: 80', 'MAX_EVENTS: 400'))
    evs = [...series, { ...moveMe, start: Date.now() + 100 * D, end: Date.now() + 100 * D + H }] // one-off cancelled, other moved far
    g.run('sync()')
    const got = changes(g)
    expect(got.map((i) => i.change).sort()).toEqual(['cancelled', 'changed'])
    expect(got.find((i) => i.change === 'changed')?.event_id).toBe(moveMe.id)
  })
  it('a deleted one-off that getEventById still returns is reported cancelled, not lost', () => {
    const gone = mk(0)
    const evs = [gone, mk(1)]
    let deleted: FakeEvent[] = []
    const g = makeCalendarGas({
      script: renderGcalScript(VARS),
      events: () => evs,
      deleted: () => deleted,
      props: { TALOS_SECRET: newWebhookSecret() },
    })
    g.run('run_(true)')
    evs.shift()
    deleted = [gone] // gone from getEvents, but getEventById still hands it back at its old start
    g.run('sync()')
    expect(changes(g).map((i) => i.change)).toEqual(['cancelled'])
    // the same for one moved far away and then deleted (found at another start)
    const evs2 = [mk(0), mk(1)]
    const moved = { ...(evs2[0] as FakeEvent), start: Date.now() + 100 * D, end: Date.now() + 100 * D + H }
    let del2: FakeEvent[] = []
    const g2 = makeCalendarGas({
      script: renderGcalScript(VARS),
      events: () => evs2,
      deleted: () => del2,
      props: { TALOS_SECRET: newWebhookSecret() },
    })
    g2.run('run_(true)')
    evs2.shift()
    del2 = [moved]
    g2.run('sync()')
    expect(changes(g2).map((i) => i.change)).toEqual(['cancelled'])
  })
  it('the 80-event cap does not cause false cancellations', () => {
    const evs = Array.from({ length: 100 }, (_, i) => mk(i))
    const { g } = setup(() => evs)
    expect(Object.keys(JSON.parse(g.props.get('TALOS_STATE') as string))).toHaveLength(80)
    g.run('sync()')
    expect(g.posted).toHaveLength(0)
    // The calendar shifts so events 80..99 now sit inside the cap and event 0 is gone: only event 0 is cancelled.
    evs.shift()
    g.run('sync()')
    const items = g.posted.flatMap((p) => JSON.parse(p.body).items as Array<{ change: string }>)
    expect(items.map((i) => i.change)).toEqual(['cancelled'])
  })
  it('trims a state object over 8,500 characters and setProperty never throws', () => {
    const big = renderGcalScript(VARS).replace('MAX_EVENTS: 80', 'MAX_EVENTS: 400')
    const evs = Array.from({ length: 400 }, (_, i) => mk(i))
    const { g } = setup(() => evs, big, 9000)
    expect((g.props.get('TALOS_STATE') as string).length).toBeLessThan(8500)
  })
})

describe('gcal module', () => {
  it('verifies Standard Webhooks and rejects a tampered body', () => {
    const body = fixture('gcal/fixtures/batch.json')
    const secret = newWebhookSecret()
    const hdr = { ...JSON.parse(JSON.stringify({})), ...signHeaders(secret, body) }
    expect(
      gcal.verify(
        { headers: hdr, rawBody: new TextEncoder().encode(body), url: 'u', now: Date.now() },
        { secrets: [secret], extra: {} },
      ),
    ).toMatchObject({ ok: true })
    expect(
      gcal.verify(
        { headers: hdr, rawBody: new TextEncoder().encode(`${body} `), url: 'u', now: Date.now() },
        { secrets: [secret], extra: {} },
      ),
    ).toMatchObject({ ok: false })
  })
  it('normalizes the fixture (invite, changed, starting, cancelled; a bad key is skipped)', async () => {
    const events = await gcal.normalize(raw(fixture('gcal/fixtures/batch.json')), conn({ integration: 'gcal' }))
    expect(events.map((e) => e.kind)).toEqual(['gcal.invite', 'gcal.changed', 'gcal.starting', 'gcal.cancelled'])
    expect(events[3]?.title).toBe('An event was cancelled')
    expect(stable(events)).toMatchSnapshot()
    for (const e of events) expect(NormalizedEvent.safeParse(e).success).toBe(true)
  })
})

import { signStandard } from '../../src/standard-webhooks.ts'

function signHeaders(secret: string, body: string) {
  return signStandard({ secret, id: 'msg_1', timestampS: Math.floor(Date.now() / 1000), body })
}

it('remembers an unchanged invitation displaced for one sync', () => {
  const events = Array.from({ length: 80 }, (_, i) => mk(i, { status: 'INVITED' }))
  const { g } = setup(() => events)
  events.push(mk(100, { start: events[0]!.start - 60_000, end: events[0]!.end - 60_000 }))
  g.run('sync()')
  events.pop()
  g.run('sync()')
  const invites = g.posted
    .flatMap((p) => JSON.parse(p.body).items)
    .filter((item) => item.change === 'invite')
    .map((item) => item.event_id)
  expect(invites).toEqual([])
})

it('reports cancellation before a start later in the same minute', () => {
  const now = Date.parse('2026-10-28T12:00:05Z')
  const events = [mk(0, { start: now + 45_000, end: now + H })]
  const g = makeCalendarGas({
    script: renderGcalScript(VARS),
    events: () => events,
    props: { TALOS_SECRET: newWebhookSecret() },
  })
  g.run('Date.now = () => ' + now)
  g.run('run_(true)')
  expect(Object.keys(JSON.parse(g.props.get('TALOS_STATE')!))).toHaveLength(1)
  events.pop()
  g.run('sync()')
  expect(g.posted.flatMap((p) => JSON.parse(p.body).items.map((item: { change: string }) => item.change))).toEqual([
    'cancelled',
  ])
})

it('reads a cancellation from saved minute-resolution state', () => {
  const events = [mk(1)]
  const { g } = setup(() => events)
  const state = JSON.parse(g.props.get('TALOS_STATE')!) as Record<string, unknown[]>
  for (const key of Object.keys(state)) state[key] = state[key]!.slice(0, 4)
  g.props.set('TALOS_STATE', JSON.stringify(state))
  events.pop()
  g.run('sync()')
  expect(g.posted.flatMap((p) => JSON.parse(p.body).items.map((item: { change: string }) => item.change))).toEqual([
    'cancelled',
  ])
})

it('does not announce a cancellation when a weekly occurrence moves beyond the window', () => {
  const start = Date.now() + 24 * H
  const occurrence = (offset: number) =>
    mk(0, {
      id: 'weekly@example.com',
      recurring: true,
      start: start + offset,
      end: start + offset + H,
    })
  const events = [occurrence(0), occurrence(7 * 24 * H)]
  const { g } = setup(() => events)
  events[0] = occurrence(20 * 24 * H)
  g.run('sync()')
  expect(g.posted.flatMap((p) => JSON.parse(p.body).items.map((i: { change: string }) => i.change))).not.toContain(
    'cancelled',
  )
})

it('reports a moved occurrence once, with its old key, even when no siblings remain in view', () => {
  const start = Date.now() + 24 * H
  const first = mk(0, { id: 'weekly@example.com', instanceId: 'first', recurring: true, start, end: start + H })
  const events = [first, { ...first, instanceId: 'later', start: start + 14 * 24 * H, end: start + 14 * 24 * H + H }]
  const { g } = setup(() => events)
  const [previous_key] = Object.keys(JSON.parse(g.props.get('TALOS_STATE')!))
  const moved = start + 60 * 24 * H
  events[0] = { ...first, start: moved, end: moved + H }
  g.run('sync()')
  g.run('sync()')
  expect(g.posted.flatMap((p) => JSON.parse(p.body).items)).toEqual([
    expect.objectContaining({ change: 'changed', previous_key, start: new Date(moved).toISOString() }),
  ])
})

it('does not match a newly visible sibling to a cancelled occurrence', () => {
  const first = mk(0, { recurring: true, instanceId: 'first' })
  const events = [first]
  const { g } = setup(() => events)
  events[0] = { ...first, instanceId: 'second', start: first.start + 24 * H, end: first.end + 24 * H }
  g.run('sync()')
  expect(g.posted.flatMap((p) => JSON.parse(p.body).items.map((i: { change: string }) => i.change))).toEqual([
    'cancelled',
  ])
})

it('retries an unavailable occurrence lookup without posting or losing the old state', () => {
  const events = [mk(0, { recurring: true })]
  const { g } = setup(() => events)
  const saved = g.props.get('TALOS_STATE')
  events.pop()
  g.run("const get = Calendar.Events.get; Calendar.Events.get = () => { throw new Error('unavailable') }")
  expect(() => g.run('sync()')).toThrow('unavailable')
  expect(g.posted).toHaveLength(0)
  expect(g.props.get('TALOS_STATE')).toBe(saved)
  g.run('Calendar.Events.get = get; sync()')
  expect(JSON.parse(g.posted[0]!.body).items[0].change).toBe('cancelled')
})
