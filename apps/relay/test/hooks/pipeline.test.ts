import { signStandard } from '@talos-app/integrations'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { expectValidFrames, framesOf, type Setup, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

async function conn(s: Setup, integration: 'generic' | 'gmail' = 'generic') {
  const c = await s.create(integration)
  if (c.secret) return { id: c.id as string, secret: c.secret as string }
  // Apps Script connections hand their secret over once, through the claim route.
  const res = await s.app.request(`${s.f.services.env.PUBLIC_ORIGIN}/hook/${integration}/${c.id}/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ claim_code: c.claim_code }),
  })
  return { id: c.id as string, secret: ((await res.json()) as { secret: string }).secret }
}
const nothingStored = (s: Setup) => {
  for (const t of ['hooks_events', 'hooks_inbound', 'hooks_dedup']) expect(s.count(t), t).toBe(0)
}

describe('POST /hook/:integration/:connection_id', () => {
  it('a signed generic webhook becomes an Inbox item, a bridge event and a push', async () => {
    const s = setup()
    const { id, secret } = await conn(s)
    const res = await s.send('generic', id, secret, {
      title: 'Deploy finished',
      summary: 'ok',
      url: 'https://example.com/d/1',
      priority: 'high',
    })
    expect(res.status).toBe(200)
    await s.drain()
    const item = framesOf(s.f.bus.toAppsLog, 'inbox.item')
    expect(item[0]?.item).toMatchObject({
      title: 'Deploy finished',
      state: 'new',
      thread: 'inbox',
      priority: 'high',
      source: 'generic',
    })
    const ev = framesOf(s.f.bus.toBridgeLog, 'hook.event')
    expect(ev).toHaveLength(1)
    expect(s.f.bus.toBridgeLog[0]?.opts).toMatchObject({ durable: true })
    expect(s.f.push.intents).toEqual([{ template: 'reply', thread_id: 'inbox' }])
    expectValidFrames(s.f)
  })

  it('401s a tampered body, missing headers and a stale timestamp; stores nothing', async () => {
    const s = setup()
    const { id, secret } = await conn(s)
    const body = '{"title":"x"}'
    const good = signStandard({ secret, id: 'm1', timestampS: Math.floor(s.f.clock.now() / 1000), body })
    const stale = signStandard({ secret, id: 'm3', timestampS: Math.floor(s.f.clock.now() / 1000) - 3600, body })
    const cases: Array<[string, string, Record<string, string>]> = [
      ['signature_mismatch', `${body} `, good],
      ['missing_header', body, {}],
      ['stale_timestamp', body, stale],
    ]
    for (const [reason, b, h] of cases) {
      const res = await s.post('generic', id, b, h)
      expect(res.status, reason).toBe(401)
      const text = await res.text()
      expect(text).not.toMatch(/mismatch|stale|missing|signature/i) // the reason never reaches the caller
    }
    await s.drain()
    nothingStored(s)
    expect(s.f.bus.toBridgeLog).toHaveLength(0)
  })

  it('the same event in two different deliveries is stored once (event-level dedup)', async () => {
    const s = setup()
    const { id, secret } = await conn(s, 'gmail')
    const batch = {
      v: 1,
      items: [
        {
          message_id: 'mm1',
          subject: 'Hi',
          from: 'a@example.com',
          text: 't',
          date: new Date(s.f.clock.now()).toISOString(),
        },
      ],
    }
    await s.send('gmail', id, secret, batch)
    await s.send('gmail', id, secret, batch)
    await s.drain()
    expect(s.events()).toHaveLength(1)
  })

  it('413s a 1.1 MB body, whether or not content-length is honest', async () => {
    const s = setup()
    const { id, secret } = await conn(s)
    const big = `{"title":"${'x'.repeat(1_100_000)}"}`
    const headers = signStandard({ secret, id: 'big', timestampS: Math.floor(s.f.clock.now() / 1000), body: big })
    expect((await s.post('generic', id, big, headers)).status).toBe(413)
    const lying = await s.post('generic', id, big, { ...headers, 'content-length': '10' })
    expect(lying.status).toBe(413)
    await s.drain()
    nothingStored(s)
  })

  it('404s an unknown connection; the 6th miss in a minute is a 429; time heals it', async () => {
    const s = setup()
    const unknown = 'cn_zzzzzzzzzzzzzzzzzzzzzz'
    const codes: number[] = []
    for (let i = 0; i < 6; i++) codes.push((await s.post('generic', unknown, '{}')).status)
    expect(codes).toEqual([404, 404, 404, 404, 404, 429])
    s.f.clock.advance(61_000)
    expect((await s.post('generic', unknown, '{}')).status).toBe(404)
  })
})

describe('durable write first', () => {
  it('the row exists before the 200, encrypted, and survives a dead worker', async () => {
    const s = setup({ autoProcess: false })
    const { id, secret } = await conn(s)
    const res = await s.send('generic', id, secret, { title: 'survive-me-marker' })
    expect(res.status).toBe(200)
    // The worker never ran (killed): the delivery is still there, and nothing was normalized.
    const row = s.f.db.prepare('select raw_enc, state from hooks_inbound').get() as { raw_enc: Buffer; state: string }
    expect(row.state).toBe('pending')
    expect(Buffer.from(row.raw_enc).includes(Buffer.from('survive-me-marker'))).toBe(false) // ciphertext, not the payload
    expect(s.events()).toHaveLength(0)
    // A fresh process picks it up on its next tick.
    await s.tick()
    expect(s.events()).toHaveLength(1)
    expect(framesOf(s.f.bus.toBridgeLog, 'hook.event')).toHaveLength(1)
  })
})

it('keeps every room change when a meeting returns to a previous location', async () => {
  const s = setup()
  const c = await s.create('gcal')
  const claim = await s.app.request(`${s.f.services.env.PUBLIC_ORIGIN}/hook/gcal/${c.id}/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ claim_code: c.claim_code }),
  })
  const { secret } = (await claim.json()) as { secret: string }
  const start = s.f.clock.now() + 3_600_000
  // What the script in the owner's Google account sends: a version is the hash of the event's state plus a running revision,
  // so the third change (the same state as the first) has the same hash and a new revision.
  for (const [location, version] of [
    ['Room B', 'hashOfRoomB_1'],
    ['Room A', 'hashOfRoomA_2'],
    ['Room B', 'hashOfRoomB_3'],
  ]) {
    s.f.clock.advance(1000)
    const item = {
      change: 'changed',
      event_key: 'reviewkey001',
      event_id: 'weekly@example.com',
      version,
      title: 'Review',
      start: new Date(start).toISOString(),
      end: new Date(start + 60_000).toISOString(),
      location,
      status: 'OWNER',
      organizer: 'owner@example.com',
    }
    expect((await s.send('gcal', c.id, secret, { v: 1, account: 'owner@example.com', items: [item] })).status).toBe(200)
    await s.drain()
  }
  expect(s.eventBodies().map((e) => e.summary.split(' · ').at(-1))).toEqual(['Room B.', 'Room A.', 'Room B.'])
})
describe('paused, and full', () => {
  it('a paused connection answers 200 and drops', async () => {
    const s = setup()
    const { id, secret } = await conn(s)
    expect((await s.api('PATCH', `/api/connections/${id}`, { status: 'paused' })).status).toBe(200)
    const res = await s.send('generic', id, secret, { title: 'x' })
    expect(res.status).toBe(200)
    await s.drain()
    nothingStored(s)
  })

  it('sheds with 429 when the raw payload store is over its share of the volume cap', async () => {
    const s = setup({ env: { VOLUME_SOFT_CAP_MB: '1' } })
    const { id, secret } = await conn(s)
    s.f.db
      .prepare(
        "insert into hooks_inbound (id, conn_id, received_at, headers, raw_enc, state) values ('hi_full', ?, ?, '{}', zeroblob(300000), 'done')",
      )
      .run(id, s.f.clock.now())
    expect((await s.send('generic', id, secret, { title: 'x' })).status).toBe(429)
    await s.drain()
    expect(s.events()).toHaveLength(0)
  })
})

it('two identical emails with different delivery keys both reach the inbox', async () => {
  const s = setup()
  const c = await s.create('zapier')
  for (const key of ['19b1c0ffee000001', '19b1c0ffee000002']) {
    const res = await s.post(
      'zapier',
      c.id,
      JSON.stringify({ title: 'Backup failed', from: 'ops@example.com', summary: 'See the log.' }),
      { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json', 'idempotency-key': key },
    )
    expect(res.status).toBe(200)
    await s.drain()
    s.f.clock.advance(86_400_000)
  }
  expect(s.eventBodies()).toHaveLength(2)
})
