import { createHmac } from 'node:crypto'
import type { IntegrationModule } from '@talos-app/integrations'
import { MAX_FRAME_BYTES, newId } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { planDigest } from '../../src/hooks/digest.ts'
import type { EventRow } from '../../src/hooks/types.ts'
import { expectValidFrames, fakeWork, framesOf, type Loose, type Setup, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const sign = (secret: string, t: string, body: string) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`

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
describe('event body', () => {
  const LONG = `start ${'long text '.repeat(300)}the very end`
  function source(): IntegrationModule {
    const base = fakeWork('slack')
    return {
      ...base,
      normalize: async (raw, conn) =>
        (await base.normalize(raw, conn)).map((e) => ({
          ...e,
          body: LONG,
          summary: 'start of a long text',
        })),
    }
  }

  const work = () =>
    setup({
      modules: { slack: source() },
      config: (c) => {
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

  it('reaches the Mac whole and stays off the apps', async () => {
    const s = work()
    const c = await s.create('slack')
    await s.send('slack', c.id, c.secret, { title: 't', id: 'b1' })
    await s.drain()
    const toMac = framesOf(s.f.bus.toBridgeLog, 'hook.event')
    expect(toMac).toHaveLength(1)
    expect(toMac[0]?.event.body).toBe(LONG)
    expect(s.eventBodies()[0]?.body).toBe(LONG) // sealed row keeps it
    expect(JSON.stringify(s.f.bus.toAppsLog)).not.toContain('the very end')
    const list = JSON.stringify(await (await s.api('GET', '/api/inbox?tab=priority')).json())
    expect(list).toContain('start of a long text')
    expect(list).not.toContain('the very end')
  })
})
it('at the largest bodies the digest stays under the frame limit and the overflow goes to "+N more"', () => {
  const full = 'x'.repeat(4500)
  const rows = Array.from({ length: 100 }, (_, i) => {
    const event = {
      id: newId('e'),
      source: 'slack',
      connection: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
      kind: 'slack.dm',
      title: `Event ${i}`.padEnd(200, 't'),
      summary: 's'.repeat(280),
      body: full,
      body_info: { full_at: 'Slack, the full place', cut_at: 4000 },
      url: `https://example.com/${'p'.repeat(600)}`,
      actor: { name: 'a'.repeat(120) },
      ts: new Date(1_800_000_000_000).toISOString(),
      thread: 'inbox',
      work: true,
      priority: 'normal',
      dedup_key: `slack:${i}:${'d'.repeat(200)}`,
    }
    return {
      event_id: event.id,
      work: 1,
      passthrough: 1,
      priority: 'normal',
      ts: event.ts,
      event_json: JSON.stringify(event),
    } as EventRow
  })
  const { body } = planDigest(setup().rt, rows, { start: 0, end: 1 }, 'covered', true)
  const f = { v: 1, type: 'hook.digest', id: newId('e'), ts: new Date().toISOString(), ...body }
  expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThan(MAX_FRAME_BYTES - 8 * 1024)
  expect(body.events.at(-1)?.title).toMatch(/^\+\d+ more/)
  const listed = body.events.length - 1
  expect(listed).toBeLessThan(100)
  expect(listed).toBeGreaterThan(20)
  expect(body.events.slice(0, listed).every((e) => e.body === full)).toBe(true)
})

describe('inbox snooze retention', () => {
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

  it('a stale read cannot undo Done, but an explicit restore can', async () => {
    const { s, id } = await one()
    await update(s, id, { state: 'done' })
    await update(s, id, { state: 'read', if_state: 'new' })
    expect(await states(s)).toEqual([])
    await update(s, id, { state: 'read' })
    expect(await states(s)).toEqual([[id, 'read']])
  })
  describe('a snoozed inbox item and the 7-day clean-up', () => {
    it('an item snoozed overnight on day seven comes back', async () => {
      const { s, id } = await one()
      await pass(s, 6 * DAY + 20 * H, DAY)
      await snooze(s, id, 10 * H)
      await pass(s, 11 * H)
      expect(await states(s)).toEqual([[id, 'new']])
    })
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

it('keeps only issues assigned to the Linear key owner', async () => {
  const ONE = 'a1b2c3d4-0000-4000-8000-000000000001'
  const TWO = 'a1b2c3d4-0000-4000-8000-000000000002'
  const key = (c: string) => `lin_api_${c.repeat(24)}`
  const KEY_ONE = key('a')
  const s = setup({
    fetch: (async (_url: string, init?: RequestInit) =>
      String(init?.body).includes('webhookCreate')
        ? Response.json({ data: { webhookCreate: { success: true } } })
        : Response.json({ data: { viewer: { id: ONE } } })) as typeof fetch,
  })
  const save = async (c: Loose, fields: Record<string, string>) =>
    (await (await s.api('POST', `/api/connections/${c.id}/credentials`, { fields })).json()) as Loose
  let n = 0
  /** Which of these people's issues reach the owner. */
  const kept = async (c: Loose, people = [ONE, TWO]) => {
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
    return s
      .eventBodies()
      .map((e) => (e.title as string).split(' ')[1])
      .sort()
  }
  const c = await s.create('linear')
  expect(await save(c, { api_key: KEY_ONE })).toMatchObject({ ok: true })
  expect(await kept(c)).toEqual([ONE])
  const row = s.f.db.prepare('select creds_enc from hooks_connections').get() as { creds_enc: Buffer }
  expect(Buffer.from(row.creds_enc).includes(KEY_ONE)).toBe(false)
})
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
})
