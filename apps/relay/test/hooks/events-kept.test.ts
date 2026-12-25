// gate-reads: apps/bridge/src/digest-copies.ts
// What happens to an event: inbox, digest, snooze, dedupe, whose it is.
import { createHmac } from 'node:crypto'
import type { IntegrationModule } from '@talos-app/integrations'
import { HookEventFrame, MAX_FRAME_BYTES, newId } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { RateLimiter } from '../../src/auth/limits.ts'
import { CorePush, NoopTransport } from '../../src/core/push.ts'
import { buildDigestBody, planDigest } from '../../src/hooks/digest.ts'
import { sealEvent } from '../../src/hooks/event-seal.ts'
import { listInbox } from '../../src/hooks/inbox.ts'
import { handleHookRequest } from '../../src/hooks/ingest.ts'
import { credsFor, getConn } from '../../src/hooks/store.ts'
import type { EventRow } from '../../src/hooks/types.ts'
import { expectValidFrames, fakeWork, framesOf, type Loose, type Setup, setup } from './harness.ts'

describe('wp3b fixes', () => {
  // PR9 review fixes (F1 re-paste grace, F4 claim redeem, F5 header strip) through the real relay.
  afterEach(() => resetAuthImplementation())

  const sign = (secret: string, t: string, body: string) =>
    `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`

  describe('WP3b review fixes', () => {
    it('F1: a re-pasted Stripe secret keeps the old one valid for 24 h, then only the new one', async () => {
      const s = setup({})
      const oldS = 'whsec_OLDoldOLDoldOLDold000001'
      const newS = 'whsec_NEWnewNEWnewNEWnew000002'
      const c = await s.create('stripe', { fields: { signing_secret: oldS } })
      await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { signing_secret: newS } })
      const send = async (secret: string, id: string) => {
        const body = JSON.stringify({ id, type: 'invoice.paid', created: 1761660000, data: { object: {} } })
        const t = String(Math.floor(s.f.clock.now() / 1000))
        return (
          await s.post('stripe', c.id, body, {
            'content-type': 'application/json',
            'stripe-signature': sign(secret, t, body),
          })
        ).status
      }
      expect(await send(newS, 'evt_a')).toBe(200)
      expect(await send(oldS, 'evt_b')).toBe(200)
      s.f.clock.advance(25 * 3600_000)
      expect(await send(oldS, 'evt_c')).toBe(401)
      expect(await send(newS, 'evt_d')).toBe(200)
    })
  })
})

describe('quiet routing', () => {
  afterEach(() => resetAuthImplementation())

  const quiet = (c: { quiet_window: { start: string; end: string } | null; timezone: string }) => {
    c.quiet_window = { start: '22:00', end: '07:00' }
    c.timezone = 'UTC'
  }

  describe('quiet window', () => {
    it('collects during the window: stored and visible, but no bridge event and no push; one digest at the end', async () => {
      const s = setup({ config: quiet })
      const c = await s.create('generic')
      s.f.clock.set(Date.parse('2026-10-28T23:30:00Z'))
      for (let i = 0; i < 3; i++)
        await s.send('generic', c.id, c.secret, { title: `n${i}`, priority: 'high' }, { id: `q${i}` })
      await s.drain()
      expect(s.events()).toHaveLength(3)
      expect(framesOf(s.f.bus.toAppsLog, 'inbox.item')).toHaveLength(3) // the app can still show them
      expect(s.f.bus.toBridgeLog).toHaveLength(0)
      expect(s.f.push.intents).toEqual([])

      s.f.clock.set(Date.parse('2026-10-29T03:00:00Z'))
      await s.tick() // still quiet
      expect(s.f.bus.toBridgeLog).toHaveLength(0)

      s.f.clock.set(Date.parse('2026-10-29T07:00:00Z'))
      await s.tick()
      const digest = framesOf(s.f.bus.toBridgeLog, 'hook.digest')
      expect(digest).toHaveLength(1)
      expect(digest[0]?.events.map((e: { title: string }) => e.title)).toEqual(['n0', 'n1', 'n2'])
      expect(digest[0]?.threads).toEqual([{ thread_id: 'inbox', counts: { generic: 3 } }])
      expect(framesOf(s.f.bus.toBridgeLog, 'hook.event')).toHaveLength(0)
      expect(s.f.push.intents).toEqual([{ template: 'overnight', count: 3 }])
      expectValidFrames(s.f)

      await s.tick() // nothing more to send
      expect(framesOf(s.f.bus.toBridgeLog, 'hook.digest')).toHaveLength(1)
      expect(s.f.push.intents).toHaveLength(1)
    })
  })

  describe('routing to threads', () => {
    it('an event for a non-inbox thread also becomes a timeline message, emitted as message.stored', async () => {
      const s = setup()
      const c = await s.create('generic', { thread: 'general' })
      await s.send('generic', c.id, c.secret, { title: 'for general' })
      await s.drain()
      const stored = framesOf(s.f.bus.toAppsLog, 'message.stored')
      expect(stored).toHaveLength(1)
      const m = stored[0]?.message
      expect(m).toMatchObject({ thread_id: 'general', author: 'hook', kind: 'event', text: 'for general', via: 'hook' })
      expect(m.event_id).toBe(s.events()[0]?.event_id)
      expect(s.f.bus.toAppsLog.find((l) => l.frame.type === 'message.stored')?.opts).toMatchObject({ durable: true })
      expect(framesOf(s.f.bus.toAppsLog, 'inbox.item')).toHaveLength(1) // the Inbox lists everything regardless
      expectValidFrames(s.f)
    })
  })
})

describe('event body', () => {
  // The whole message text (`body`, #2060) travels with the event: stored sealed, sent to the Mac on the hook.event frame,
  afterEach(() => resetAuthImplementation())

  const LONG = `start ${'long text '.repeat(300)}the very end`

  /** The fake work source, with the body a long message carries (`withBody`) or without one. */
  function source(withBody: boolean): IntegrationModule {
    const base = fakeWork('slack')
    return {
      ...base,
      normalize: async (raw, conn) =>
        (await base.normalize(raw, conn)).map((e) => ({
          ...e,
          ...(withBody ? { body: LONG, body_info: { full_at: 'Slack, the full place', cut_at: 4000 } } : {}),
          summary: 'start of a long text',
        })),
    }
  }

  const work = (withBody: boolean, quiet = false) =>
    setup({
      modules: { slack: source(withBody) },
      config: (c) => {
        if (quiet) {
          c.quiet_window = { start: '22:00', end: '07:00' }
          c.timezone = 'UTC'
        }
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
        c.work.retention = 'buffer'
      },
    })

  describe('event body through the relay', () => {
    it('reaches the Mac whole and stays off the apps', async () => {
      const s = work(true)
      const c = await s.create('slack')
      await s.send('slack', c.id, c.secret, { title: 't', id: 'b1' })
      await s.drain()
      const toMac = framesOf(s.f.bus.toBridgeLog, 'hook.event')
      expect(toMac).toHaveLength(1)
      expect(toMac[0]?.event.body).toBe(LONG)
      expect(HookEventFrame.safeParse(toMac[0]).success).toBe(true)
      expect(toMac[0]?.event.body_info).toEqual({ full_at: 'Slack, the full place', cut_at: 4000 })
      expect(s.eventBodies()[0]?.body).toBe(LONG) // sealed row keeps it
      // the apps: the live frame, the list API and the stored item show the short summary only
      expect(JSON.stringify(s.f.bus.toAppsLog)).not.toContain('the very end')
      expect(JSON.stringify(s.f.bus.toAppsLog)).not.toContain('the full place')
      const list = JSON.stringify(await (await s.api('GET', '/api/inbox?tab=priority')).json())
      expect(list).toContain('start of a long text')
      expect(list).not.toContain('the very end')
      expect(list).not.toContain('the full place')
    })
  })
})

describe('digest body', () => {
  // #2064: the digest frame carries the full text (#2060) of a work (passthrough) event, because the relay deletes that row once the
  // Mac acks the digest and the Mac's copy is then the only one. Owner rows can still be fetched, so they keep it off. The on-demand
  // `GET /bridge/digest` and the apps never get it.
  afterEach(() => resetAuthImplementation())

  const BODY_MAX = 4500
  const row = (
    i: number,
    passthrough: 0 | 1,
    body: string,
    priority: 'high' | 'normal' | 'low' = 'normal',
  ): EventRow => {
    const id = newId('e')
    const event = {
      id,
      source: 'slack',
      connection: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
      kind: 'slack.dm',
      title: `Event ${i}`.padEnd(200, 't'),
      summary: 's'.repeat(280),
      body,
      body_info: { full_at: 'Slack, the full place', cut_at: 4000 },
      url: `https://example.com/${'p'.repeat(600)}`,
      actor: { name: 'a'.repeat(120) },
      ts: new Date(1_800_000_000_000).toISOString(),
      thread: 'inbox',
      work: passthrough === 1,
      priority,
      dedup_key: `slack:${i}:${'d'.repeat(200)}`,
    }
    return {
      event_id: id,
      conn_id: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
      integration: 'slack',
      thread: 'inbox',
      priority,
      work: passthrough,
      passthrough,
      ts: event.ts,
      event_json: JSON.stringify(event),
      created_at: i,
    } as unknown as EventRow
  }
  const win = { start: 0, end: 1 }

  describe('digest frame body', () => {
    it('a passthrough row keeps its body in the frame; an owner row does not', () => {
      const s = setup()
      const rows = [row(1, 1, 'WORK-BODY'), row(2, 0, 'OWNER-BODY')]
      const { events } = planDigest(s.rt, rows, win, 'covered', true).body
      expect(events[0]?.body).toBe('WORK-BODY')
      expect(events[1]?.body).toBeUndefined()
      expect(events[0]?.body_info).toEqual({ full_at: 'Slack, the full place', cut_at: 4000 }) // it goes where the body goes
      expect(events[1]?.body_info).toBeUndefined()
    })

    it('at the largest bodies the digest stays under the frame limit and the overflow goes to "+N more"', () => {
      const s = setup()
      const rows = Array.from({ length: 100 }, (_, i) => row(i, 1, 'x'.repeat(BODY_MAX)))
      const body = planDigest(s.rt, rows, win, 'covered', true).body
      const f = { v: 1, type: 'hook.digest', id: newId('e'), ts: new Date().toISOString(), ...body }
      expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThan(MAX_FRAME_BYTES - 8 * 1024)
      expect(body.events.at(-1)?.title).toMatch(/^\+\d+ more/)
      const listed = body.events.length - 1
      expect(listed).toBeLessThan(100)
      expect(listed).toBeGreaterThan(20)
      expect(body.events.slice(0, listed).every((e) => e.body?.length === BODY_MAX)).toBe(true)
    })
  })
})

describe('events at rest', () => {
  // The relay reads inbox and webhook events whether a row holds plain text (event_json) or a sealed event (event_enc), and
  // one row that no longer opens degrades only itself. Writing sealed rows is tested in events-sealed-at-rest.test.ts.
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
})

describe('inbox snooze retention', () => {
  // The clean-up keeps an item nobody has opened 30 days and a handled one BUFFER_DAYS, and leaves a snoozed item alone.
  afterEach(() => resetAuthImplementation())
  const H = 3600_000
  const DAY = 24 * H
  const FRAME = { v: 1, type: 'inbox.update', id: '01JBF3WA0H1J2K3M4N5P6Q7R8S', ts: '2026-10-28T15:00:00.000Z' }

  async function one(opts: Parameters<typeof setup>[0] = {}) {
    const s = setup(opts)
    const c = await s.create('generic')
    const ts = new Date(s.f.clock.now()).toISOString()
    await s.send('generic', c.id, c.secret, { title: 'Sign the lease', priority: 'high', ts }, { id: 'i1' })
    await s.drain()
    const id = (await list(s))[0]?.id as string
    expect(id).toBeTruthy()
    return { s, id }
  }
  const list = async (s: Setup, state = '') =>
    ((await (await s.api('GET', `/api/inbox?tab=priority${state}`)).json()) as { items: Loose[] }).items
  const states = async (s: Setup) => (await list(s)).map((i) => [i.id, i.state])
  const update = (s: Setup, id: string, over: Loose) => s.f.bus.injectAppFrame({ ...FRAME, event_id: id, ...over })
  const snooze = (s: Setup, id: string, ms: number) =>
    update(s, id, { state: 'snoozed', snooze_until: new Date(s.f.clock.now() + ms).toISOString() })
  async function pass(s: Setup, ms: number, step = H) {
    for (let left = ms; left > 0; left -= step) {
      s.f.clock.advance(Math.min(step, left))
      await s.tick()
    }
  }

  describe('a snoozed inbox item and the 7-day clean-up', () => {
    it.each([
      ['day 3 (control)', 3 * DAY],
      ['day 7', 6 * DAY + 20 * H],
    ])('an item snoozed overnight on %s comes back', async (_n, age) => {
      const { s, id } = await one()
      await pass(s, age, DAY)
      await snooze(s, id, 10 * H)
      await pass(s, 11 * H)
      expect(await states(s)).toEqual([[id, 'new']])
      expect(framesOf(s.f.bus.toAppsLog, 'inbox.update').map((f) => f.state)).toEqual(['snoozed', 'new'])
    })

    it.each(['new', 'read', 'done'])(
      'an old snoozed item the owner moves to %s is not deleted at once',
      async (state) => {
        const { s, id } = await one()
        await pass(s, 6 * DAY + 20 * H, DAY)
        await snooze(s, id, 2 * DAY)
        await pass(s, DAY)
        await update(s, id, { state })
        await pass(s, (state === 'new' ? 29 : 6) * DAY, DAY)
        expect((await list(s, state === 'done' ? '&state=done' : '')).map((i) => [i.id, i.state])).toEqual([
          [id, state],
        ])
        await pass(s, DAY + H)
        expect(s.count('hooks_events')).toBe(0)
      },
    )

    it('an item nobody opened is kept past 7 days and marked before it goes; opening it keeps it 7 more (#2400)', async () => {
      const { s, id } = await one()
      await pass(s, 29 * DAY, DAY)
      expect((await list(s))[0]).toMatchObject({ id, state: 'new', expires_soon: true })
      await update(s, id, { state: 'read' })
      await pass(s, 6 * DAY, DAY)
      expect(await states(s)).toEqual([[id, 'read']])
    })
  })

  it('a snooze never keeps a work item the Mac has not taken past its week', async () => {
    const { s, id } = await one()
    s.f.db.prepare('update hooks_events set passthrough = 1, delivered_at = null where event_id = ?').run(id)
    await snooze(s, id, 20 * DAY)
    await pass(s, 7 * DAY, DAY)
    expect(s.count('hooks_events')).toBe(0)
  })
})

describe('inbox done', () => {
  // Audit D35: the Done view (`GET /api/inbox?state=done`) and Restore (done -> read), against the real relay hooks.
  afterEach(() => resetAuthImplementation())

  const upd = (over: Record<string, unknown>) => ({
    v: 1,
    type: 'inbox.update',
    id: '01JBF3WA0H1J2K3M4N5P6Q7R8S',
    ts: '2026-10-28T15:00:00.000Z',
    ...over,
  })

  type List = { items: Array<{ id: string; title: string; state: string; snooze_until?: string }>; counts: object }
  const get = async (s: ReturnType<typeof setup>, q: string) =>
    (await (await s.api('GET', `/api/inbox${q}`)).json()) as List

  async function seed(
    s: ReturnType<typeof setup>,
    items: Array<{ title: string; priority: 'high' | 'normal' | 'low' }>,
  ) {
    const c = await s.create('generic')
    for (const [i, it] of items.entries()) {
      s.f.clock.advance(1000)
      await s.send('generic', c.id, c.secret, { ...it, ts: new Date(s.f.clock.now()).toISOString() }, { id: `i${i}` })
    }
    await s.drain()
  }
  describe('inbox Done view', () => {
    it('lists done items of both tabs, newest first, and the default lists still exclude them', async () => {
      const s = setup()
      await seed(s, [
        { title: 'a', priority: 'high' },
        { title: 'b', priority: 'low' },
        { title: 'c', priority: 'normal' },
      ])
      // finish a (high) then b (low); c stays open
      const all = await get(s, '?tab=priority')
      const other = await get(s, '?tab=other')
      const a = all.items.find((i) => i.title === 'a')?.id as string
      const b = other.items.find((i) => i.title === 'b')?.id as string
      await s.f.bus.injectAppFrame(upd({ event_id: a, state: 'done' }))
      s.f.clock.advance(1000)
      await s.f.bus.injectAppFrame(upd({ event_id: b, state: 'done' }))

      const done = await get(s, '?state=done')
      expect(done.items.map((i) => i.title).sort()).toEqual(['a', 'b'])
      expect(done.items.every((i) => i.state === 'done')).toBe(true)
      expect((await get(s, '?tab=priority')).items.map((i) => i.title)).toEqual(['c'])
      expect((await get(s, '?tab=other')).items).toHaveLength(0)
      expect(await get(s, '')).toMatchObject({ counts: { priority: 1, other: 0 } }) // counts stay open-item counts
    })
  })

  describe('Restore: done -> read', () => {
    it('moves the item back to its tab, off the Done view, and tells every app', async () => {
      const s = setup()
      await seed(s, [{ title: 'a', priority: 'high' }])
      const a = (await get(s, '')).items[0]?.id as string
      await s.f.bus.injectAppFrame(upd({ event_id: a, state: 'done' }))
      expect((await get(s, '?state=done')).items).toHaveLength(1)

      await s.f.bus.injectAppFrame(upd({ event_id: a, state: 'read' }))

      expect((await get(s, '?state=done')).items).toEqual([])
      const back = await get(s, '?tab=priority')
      expect(back.items.map((i) => ({ id: i.id, state: i.state }))).toEqual([{ id: a, state: 'read' }])
      expect(back.counts).toEqual({ priority: 1, other: 0 })
      const echoed = framesOf(s.f.bus.toAppsLog, 'inbox.update')
      expect(echoed.at(-1)).toMatchObject({ event_id: a, state: 'read' })
      expectValidFrames(s.f)
    })
  })

  describe('a read that waits on the item still being new', () => {
    it('a late read cannot reopen a finished item, but a real Restore still can', async () => {
      const s = setup()
      await seed(s, [{ title: 'a', priority: 'high' }])
      const id = (await get(s, '?tab=priority')).items[0]?.id as string
      // another tab finishes it; this tab's earlier read (sent on open, while the item was new) arrives afterwards
      await s.f.bus.injectAppFrame(upd({ event_id: id, state: 'done' }))
      await s.f.bus.injectAppFrame(upd({ event_id: id, state: 'read', if_state: 'new' }))
      expect((await get(s, '?state=done')).items.map((i) => i.id)).toEqual([id])
      expect((await get(s, '?tab=priority')).items).toHaveLength(0)
      // Restore sends no precondition
      await s.f.bus.injectAppFrame(upd({ event_id: id, state: 'read' }))
      expect((await get(s, '?state=done')).items).toHaveLength(0)
      expect((await get(s, '?tab=priority')).items.map((i) => i.state)).toEqual(['read'])
    })
  })
})

describe('linear assigned', () => {
  // "Issues assigned to you" (on by default) needs to know who the owner is. The Linear user id is optional in setup, so
  // the relay asks Linear whose API key it was given; an id the owner typed always wins.
  afterEach(() => resetAuthImplementation())

  const ONE = 'a1b2c3d4-0000-4000-8000-000000000001'
  const TWO = 'a1b2c3d4-0000-4000-8000-000000000002'
  const TYPED = 'a1b2c3d4-0000-4000-8000-000000000003'
  const key = (c: string) => `lin_api_${c.repeat(24)}`
  const KEY_ONE = key('a')
  const KEY_TWO = key('b')

  const viewer = (id: unknown) => Response.json({ data: { viewer: { id } } })
  /** Key one belongs to ONE, key two to TWO. */
  const owners = (apiKey: string): Response | Promise<Response> => viewer(apiKey === KEY_ONE ? ONE : TWO)

  function linear(whose: (apiKey: string) => Response | Promise<Response> = owners, webhook = () => true) {
    const api = { whose, webhook }
    const s = setup({
      fetch: (async (_url: string, init?: RequestInit) =>
        String(init?.body).includes('webhookCreate')
          ? Response.json({ data: { webhookCreate: { success: api.webhook() } } })
          : api.whose(new Headers(init?.headers).get('authorization') ?? '')) as unknown as typeof fetch,
    })
    const save = async (c: Loose, fields: Record<string, string>) =>
      (await (await s.api('POST', `/api/connections/${c.id}/credentials`, { fields })).json()) as Loose
    let n = 0
    /** Which of these people's issues reach the owner. */
    const kept = async (c: Loose, people = [ONE, TWO, TYPED]) => {
      const before = s.events().length
      for (const assigneeId of people) {
        n += 1
        const body = JSON.stringify({
          action: 'update',
          type: 'Issue',
          createdAt: new Date(s.f.clock.now()).toISOString(),
          data: { id: `i${n}`, identifier: `EX-${n}`, title: assigneeId, assigneeId },
          actor: { name: 'Sam Sender' },
          webhookTimestamp: s.f.clock.now(),
        })
        const sent = await s.post('linear', c.id as string, body, {
          'linear-signature': createHmac('sha256', c.secret as string)
            .update(body)
            .digest('hex'),
          'linear-delivery': `del-${n}`,
        })
        expect(sent.status).toBe(200)
        await s.drain()
      }
      const all = s.eventBodies()
      const fresh = all.filter((e) => Number(/^EX-(\d+)/.exec(e.title as string)?.[1]) > n - people.length)
      expect(fresh).toHaveLength(all.length - before)
      for (const e of fresh) expect(e.priority).toBe('high')
      return fresh.map((e) => (e.title as string).split(' ')[1]).sort()
    }
    return { s, api, save, kept }
  }

  describe('Linear: issues assigned to the owner', () => {
    it('arrive when the optional user id was left empty, and nobody else’s do', async () => {
      const { s, save, kept } = linear()
      const c = await s.create('linear')
      expect(await save(c, { api_key: KEY_ONE })).toMatchObject({ ok: true })
      expect(await kept(c)).toEqual([ONE])
      expect(credsFor(s.rt, c.id).api_key).toBeUndefined()
      expect(JSON.stringify(getConn(s.rt, c.id))).not.toContain('lin_api_')
    })
  })

  describe('Linear: a user id the owner typed', () => {
    it('wins over the key’s, in the same save and over later keys', async () => {
      const { s, save, kept } = linear()
      const c = await s.create('linear')
      await save(c, { api_key: KEY_ONE, user_id: TYPED })
      expect(await kept(c)).toEqual([TYPED])
      await save(c, { api_key: KEY_TWO })
      expect(await kept(c)).toEqual([TYPED])
    })
  })
})

describe('muted thread push', () => {
  afterEach(() => resetAuthImplementation())

  // The real rules (CorePush) behind the fake services' push, so the per-thread setting decides as it does in the relay.
  function withRealPush(s: ReturnType<typeof setup>) {
    const transport = new NoopTransport()
    const store = {
      listSubs: () => [{ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } }],
      listPushDevices: () => [],
      openCards: () => [],
      unreadByThread: () => ({}),
      allStatuses: () => [],
      pushRef: () => 'ref',
      getState: () => null,
      setState: () => undefined,
      deleteState: () => undefined,
    }
    const push = new CorePush({
      store: store as never,
      clock: s.f.services.clock,
      log: s.f.services.log,
      transport,
      config: () => s.f.services.agentConfig(),
    })
    s.f.services.push = push as never
    return transport
  }
  const thread = (id: string, notify: 'all' | 'needs_you' | 'off') => ({
    id,
    name: id,
    kind: 'agent',
    order: 9,
    notify,
    archived: false,
    created_at: '2026-10-01T00:00:00.000Z',
  })

  describe('events in a thread the owner muted', () => {
    it('counts only what would ring by day, and the digest to the Mac still lists everything', async () => {
      const s = setup({
        config: (c) => {
          c.threads.push(
            thread('builds', 'off') as never,
            thread('errands', 'needs_you') as never,
            thread('family', 'all') as never,
          )
          c.quiet_window = { start: '22:00', end: '07:00' }
          c.timezone = 'UTC'
        },
      })
      const t = withRealPush(s)
      s.f.clock.set(Date.parse('2026-10-28T23:30:00Z'))
      for (const [id, priority] of [
        ['builds', 'high'],
        ['errands', 'high'],
        ['family', 'high'],
        ['family', 'normal'],
        ['family', 'low'],
      ] as const) {
        const c = await s.create('generic', { thread: id })
        await s.send('generic', c.id, c.secret, { title: `${id} ${priority}`, priority })
      }
      await s.drain()
      s.f.clock.set(Date.parse('2026-10-29T07:00:00Z'))
      await s.tick()
      expect(t.sent.map((x) => x.payload.notification.body)).toEqual(['Overnight: 2 items'])
      const digest = framesOf(s.f.bus.toBridgeLog, 'hook.digest')
      expect(digest).toHaveLength(1)
      expect(digest[0]?.events.map((e: { title: string }) => e.title)).toEqual([
        'builds high',
        'errands high',
        'family high',
        'family normal',
        'family low',
      ])
      await s.tick()
      expect(t.sent).toHaveLength(1)
      expect(framesOf(s.f.bus.toBridgeLog, 'hook.digest')).toHaveLength(1)
    })
  })
})

describe('slack rate budget', () => {
  afterEach(() => resetAuthImplementation())

  const WORK_THREAD = {
    id: 'work',
    name: 'Work',
    icon: 'briefcase',
    kind: 'fixed' as const,
    order: 5,
    notify: 'all' as const,
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
  }
  const OLD = '0123456789abcdef0123456789abcdef'

  describe('Slack channel chatter does not spend the per-connection rate budget', () => {
    it('a DM after 120 unrelated channel messages in a minute is stored, not 200-and-dropped', async () => {
      const s = setup({
        random: () => 0,
        config: (c) => {
          c.threads.push(WORK_THREAD)
          c.work.thread = 'work'
          c.work.enabled = ['slack']
        },
      })
      const owner = await s.create('slack', { fields: { signing_secret: OLD } })
      const reasons = () =>
        (
          s.f.db
            .prepare('select reason from hooks_deliveries where conn_id = ? order by at, id')
            .all(owner.id) as Array<{
            reason: string
          }>
        ).map((r) => r.reason)
      const limiter = new RateLimiter(s.f.services.clock)
      const admit = (connId: string, kind?: 'old_secret' | 'drop') => {
        if (kind === 'drop') return limiter.take('hook_drop', connId).ok ? ('ok' as const) : ('conn' as const)
        if (!limiter.take('hook_conn', connId).ok) return 'conn' as const
        return limiter.take('hook', '*').ok ? ('ok' as const) : ('global' as const)
      }
      let n = 0
      const deliver = (ev: object) => {
        n++
        const body = JSON.stringify({
          type: 'event_callback',
          team_id: 'T0EXAMPLE',
          api_app_id: 'A0OWNAPP1',
          event_id: `Ev0C${n}`,
          authorizations: [{ user_id: 'U0OWNER', is_bot: false }],
          event: {
            type: 'message',
            channel: 'D0EXAMPLE',
            channel_type: 'im',
            text: 'hi',
            ts: `1761660000.${n}`,
            ...ev,
          },
        })
        const ts = String(Math.floor(s.f.clock.now() / 1000))
        const bytes = new TextEncoder().encode(body)
        return handleHookRequest(s.rt, {
          integration: 'slack',
          connId: owner.id,
          method: 'POST',
          url: `https://x/hook/slack/${owner.id}`,
          ip: '3.3.3.3',
          headers: {
            'content-type': 'application/json',
            'x-slack-request-timestamp': ts,
            'x-slack-signature': `v0=${createHmac('sha256', OLD).update(`v0:${ts}:${body}`).digest('hex')}`,
          },
          readBody: async () => bytes,
          admit,
        })
      }
      for (let i = 0; i < 120; i++)
        await deliver({ user: 'U0PERSON1', channel: 'C0BUSY', channel_type: 'channel', text: `chatter ${i}` })
      expect(s.count('hooks_inbound')).toBe(0)
      const res = await deliver({ user: 'U0BOSS01', text: 'urgent: call me' })
      expect(res.status).toBe(200)
      expect(reasons().at(-1)).not.toBe('over_limit')
      await s.drain()
      expect(s.eventBodies().map((e) => (e as { kind: string }).kind)).toEqual(['slack.dm'])
    })
  })
})

describe('event push thread', () => {
  afterEach(() => resetAuthImplementation())

  type Notify = 'all' | 'needs_you' | 'off'
  type Priority = 'high' | 'normal' | 'low'

  const thread = (id: string, notify: Notify) => ({
    id,
    name: id,
    kind: 'agent',
    order: 9,
    notify,
    archived: false,
    created_at: '2026-10-01T00:00:00.000Z',
  })

  /**
   * One event per entry, each from its own connection and thread, all waiting in the same delivery pass. The real rules
   * (CorePush) sit behind the fake services, so the per-thread setting decides as it does in the relay.
   */
  async function onePass(events: Array<{ id: string; notify: Notify; priority: Priority }>) {
    const s = setup({
      autoProcess: false,
      config: (c) => void c.threads.push(...events.map((e) => thread(e.id, e.notify) as never)),
    })
    const transport = new NoopTransport()
    const store = {
      listSubs: () => [{ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } }],
      listPushDevices: () => [],
      openCards: () => [],
      unreadByThread: () => ({}),
      allStatuses: () => [],
      pushRef: () => 'ref',
      getState: () => null,
      setState: () => undefined,
      deleteState: () => undefined,
    }
    s.f.services.push = new CorePush({
      store: store as never,
      clock: s.f.services.clock,
      log: s.f.services.log,
      transport,
      config: () => s.f.services.agentConfig(),
    }) as never
    for (const e of events) {
      const c = await s.create('generic', { thread: e.id })
      await s.send('generic', c.id, c.secret, { title: e.id, priority: e.priority })
    }
    await s.tick()
    // The agent gets every event, whatever rings.
    expect(framesOf(s.f.bus.toBridgeLog, 'hook.event').map((f) => f.event.title)).toEqual(events.map((e) => e.id))
    return transport.sent.map((x) => x.payload.talos.thread_id)
  }

  describe('which thread the push for a delivery pass is about', () => {
    it.each(['off', 'needs_you'] as const)(
      'a first thread set to "%s" does not swallow the push of the next thread',
      async (notify) => {
        expect(
          await onePass([
            { id: 'builds', notify, priority: 'high' },
            { id: 'family', notify: 'all', priority: 'high' },
          ]),
        ).toEqual(['family'])
      },
    )
  })
})

describe('bad event', () => {
  // Review fix #13: module output is parsed against NormalizedEvent before it is stored or sent to the Mac.
  afterEach(() => resetAuthImplementation())

  function moduleWithTs(ts: string): IntegrationModule {
    const base = fakeWork('generic')
    return {
      ...base,
      setup: { ...base.setup, category: 'personal', default_thread: 'inbox' },
      normalize: async (raw, conn) => {
        const [e] = await base.normalize(raw, conn)
        return [{ ...(e as object), ts, dedup_key: `bad:${raw.receivedAt}`, work: false } as never]
      },
    }
  }

  describe('events a module returns', () => {
    it('an event with an unparseable timestamp is dropped, not stored or sent', async () => {
      const s = setup({ modules: { generic: moduleWithTs('+033658-01-01T00:00:00.000Z') } })
      const c = await s.create('generic')
      expect((await s.send('generic', c.id, c.secret, { title: 'x' })).status).toBe(200)
      await s.drain()
      expect(s.events()).toHaveLength(0)
      expect(s.f.bus.toBridgeLog.filter((l) => l.frame.type === 'hook.event')).toHaveLength(0)
    })
  })
})

describe('replay dedup', () => {
  // Review fix #23: GitHub, Jira and Linear dedup on an unsigned delivery-id header. A captured signed body replayed with a
  // fresh id must still be recognised, so the relay also dedups on the hash of the signed body.
  afterEach(() => resetAuthImplementation())

  describe('replayed signed bodies', () => {
    it('GitHub: the same signed body under a new delivery id is stored once', async () => {
      const s = setup()
      const c = await s.create('github')
      const body = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 })
      const sig = `sha256=${createHmac('sha256', c.secret).update(body).digest('hex')}`
      const send = (delivery: string) =>
        s.post('github', c.id, body, {
          'content-type': 'application/json',
          'x-hub-signature-256': sig,
          'x-github-event': 'ping',
          'x-github-delivery': delivery,
        })
      expect((await send('11111111-aaaa')).status).toBe(200)
      expect((await send('22222222-bbbb')).status).toBe(200)
      await s.drain()
      expect(s.count('hooks_inbound')).toBe(1)
      const dup = s.f.db.prepare("select count(*) as n from hooks_deliveries where reason = 'duplicate'").get() as {
        n: number
      }
      expect(dup.n).toBe(1)
    })
  })
})

describe('digest size', () => {
  // Bughunt C: a digest must fit in a frame. 200 events at their full field sizes are over 256 KiB, which the Mac refuses
  // as unparseable (no id, so no ack), and the relay resends forever. The digest is capped by bytes, not only by count.
  afterEach(() => resetAuthImplementation())

  function bigRow(i: number, priority: 'high' | 'normal' | 'low'): EventRow {
    const id = newId('e')
    const event = {
      id,
      source: 'generic',
      connection: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
      kind: 'generic.event',
      title: `Event ${i} `.padEnd(200, 't'),
      summary: 's'.repeat(280),
      url: `https://example.com/${'p'.repeat(600)}`,
      actor: { name: 'a'.repeat(120) },
      ts: new Date().toISOString(),
      thread: 'inbox',
      work: false,
      priority,
      dedup_key: `generic:${i}:${'d'.repeat(200)}`,
    }
    return {
      event_id: id,
      conn_id: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
      integration: 'generic',
      thread: 'inbox',
      priority,
      work: 0,
      ts: event.ts,
      event_json: JSON.stringify(event),
      created_at: i,
    } as EventRow
  }

  describe('hook.digest size', () => {
    it('200 full-size events fit in one frame and say how many were left out', () => {
      const s = setup()
      const rows = Array.from({ length: 200 }, (_, i) => bigRow(i, i % 10 === 0 ? 'high' : 'normal'))
      const body = buildDigestBody(s.rt, rows, { start: 0, end: 1 })
      const frame = { v: 1, type: 'hook.digest', id: newId('e'), ts: new Date().toISOString(), ...body }
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(MAX_FRAME_BYTES - 8 * 1024)
      expect(body.events.length).toBeLessThanOrEqual(200)
      const highs = body.events.filter((e) => e.priority === 'high')
      expect(highs).toHaveLength(20) // a high-priority item is never the one left out
      expect(body.events.at(-1)?.title).toMatch(/^\+\d+ more/)
      expect(body.events.some((e) => e.summary.startsWith('s'.repeat(10)))).toBe(true)
    })
  })
})
