// What a webhook delivery may do, spend and leave behind.

import { createHmac } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation, setAuthImplementation } from '../../src/auth/contract.ts'
import { RateLimiter } from '../../src/auth/limits.ts'
import { sealLegacyEvents } from '../../src/hooks/event-seal.ts'
import { listInbox } from '../../src/hooks/inbox.ts'
import { storeEvents } from '../../src/hooks/route.ts'
import { runtimeFor } from '../../src/hooks/runtime.ts'
import { startTestRelay } from '../core/harness.ts'
import { createTestAuth } from '../helpers/test-auth.ts'
import { fakeWork, framesOf, type Loose, setup } from './harness.ts'

describe('hook admit order', () => {
  afterEach(() => resetAuthImplementation())

  it('a delivery refused by the relay-wide hook limit does not spend its connection budget (Slack events then dropped with 200)', async () => {
    const s = setup({
      modules: { slack: fakeWork('slack') },
      config: (c) => {
        c.threads.push({
          id: 'work',
          name: 'Work',
          icon: 'briefcase',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
        })
        c.work.thread = 'work'
        c.work.enabled = ['slack']
        c.work.retention = 'passthrough'
      },
    })
    const limiter = new RateLimiter(s.f.clock)
    setAuthImplementation(
      {
        ...createTestAuth(),
        takeRate: (_c, name, key) => limiter.take(name, key ?? '198.51.100.1'),
        giveRate: (_c, name, key) => limiter.give(name, key ?? '198.51.100.1'),
      },
      { test: true },
    )
    const c = await s.create('slack')
    const { id, secret } = { id: c.id as string, secret: c.secret as string }

    for (let i = 0; i < 600; i++) limiter.take('hook', 'x') // another connection used the relay-wide budget

    for (let i = 0; i < 120; i++) {
      const r = await s.send('slack', id, secret, { title: `ev ${i}`, id: `a${i}` })
      expect(r.status).toBe(429)
    }

    s.f.clock.advance(10_000) // global has ~100 tokens back
    for (let i = 0; i < 30; i++) await s.send('slack', id, secret, { title: `later ${i}`, id: `b${i}` })
    await s.drain()
    const dropped = (
      s.f.db.prepare("select count(*) n from hooks_deliveries where conn_id = ? and reason = 'over_limit'").get(id) as {
        n: number
      }
    ).n
    expect(dropped).toBe(0)
    expect(s.events().length).toBe(30)
  })

  it('one connection far over its own limit does not use up the relay-wide budget for the others', async () => {
    const s = setup({
      modules: { slack: fakeWork('slack'), linear: fakeWork('linear') },
      config: (c) => {
        c.threads.push({
          id: 'work',
          name: 'Work',
          icon: 'briefcase',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
        })
        c.work.thread = 'work'
        c.work.enabled = ['slack', 'linear']
        c.work.retention = 'passthrough'
      },
    })
    const limiter = new RateLimiter(s.f.clock)
    setAuthImplementation(
      {
        ...createTestAuth(),
        takeRate: (_c, name, key) => limiter.take(name, key ?? '198.51.100.1'),
        giveRate: (_c, name, key) => limiter.give(name, key ?? '198.51.100.1'),
      },
      { test: true },
    )
    const a = await s.create('linear')
    const b = await s.create('slack')
    for (let i = 0; i < 700; i++)
      await s.send('linear', a.id as string, a.secret as string, { title: `n${i}`, id: `n${i}` })
    const r = await s.send('slack', b.id as string, b.secret as string, { title: 'quiet', id: 'q1' })
    expect(r.status).toBe(200)
  })
})

describe('events sealed at rest', () => {
  // Inbox and webhook event text is encrypted at rest, and rows from before that stay readable and get sealed.
  afterEach(() => resetAuthImplementation())

  const MARK = 'ZXQ-hook-title-marker'

  function sample(title: string, id = newId('e')): Loose {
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
    }
  }

  /** Writes a row the way a build from before sealing did. */
  function legacyRow(s: ReturnType<typeof setup>, title: string, id = newId('e')) {
    s.f.db
      .prepare(
        `insert into hooks_events (event_id, conn_id, integration, thread, priority, work, ts, event_json, collected, passthrough, created_at)
       values (?, 'cn_AAAAAAAAAAAAAAAAAAAAAA', 'generic', 'inbox', 'normal', 0, ?, ?, 0, 0, ?)`,
      )
      .run(id, new Date().toISOString(), JSON.stringify(sample(title, id)), s.f.clock.now())
    return id
  }

  describe('event text at rest', () => {
    it('a webhook title is in no column of the stored row, yet reaches the inbox, the apps and the Mac', async () => {
      const s = setup()
      const c = await s.create('generic')
      await s.send('generic', c.id, c.secret, { title: MARK }, { id: 'rest1' })
      await s.drain()
      const stored = JSON.stringify(s.events().map((r) => ({ ...r, event_enc: r.event_enc?.toString('latin1') })))
      expect(s.events()).toHaveLength(1)
      expect(stored).not.toContain(MARK)
      expect(Buffer.from(s.events()[0]?.event_enc).includes(MARK)).toBe(false)
      expect(s.eventBodies()[0]?.title).toBe(MARK)
      const inbox = [...listInbox(s.rt, 'priority').items, ...listInbox(s.rt, 'other').items]
      expect(inbox.map((i) => i.title)).toEqual([MARK])
      expect(JSON.stringify(framesOf(s.f.bus.toBridgeLog, 'hook.event'))).toContain(MARK)
    })

    it('the database file and its write-ahead log hold no readable event text', async () => {
      const relay = await startTestRelay()
      const rt = runtimeFor(relay.relay.services)
      relay.relay.services.db.transaction(() =>
        storeEvents(rt, [{ event: sample(`${MARK}-file`) as never, rawId: null }]),
      )()
      relay.runtime.store.db.pragma('wal_checkpoint(FULL)')
      const hits = readdirSync(relay.dir)
        .filter((f) => f.startsWith('relay.sqlite'))
        .filter((f) => readFileSync(join(relay.dir, f)).includes(MARK))
      await relay.stop()
      expect(hits).toEqual([])
    })
  })

  describe('rows from before sealing', () => {
    it('stay readable as they are, then get sealed and keep reading the same', () => {
      const s = setup()
      const id = legacyRow(s, `${MARK}-old`)
      expect(listInbox(s.rt, 'priority').items.map((i) => i.title)).toEqual([`${MARK}-old`])
      expect(sealLegacyEvents(s.f.services)).toBe(1)
      const [row] = s.events()
      expect(row).toMatchObject({ event_id: id, event_json: '' })
      expect(JSON.stringify(row)).not.toContain(MARK)
      expect(listInbox(s.rt, 'priority').items.map((i) => i.title)).toEqual([`${MARK}-old`])
      expect(sealLegacyEvents(s.f.services)).toBe(0) // nothing left to do, nothing re-sealed
    })

    it('the tick seals a plain row an older build wrote after the deploy', async () => {
      const s = setup()
      legacyRow(s, 'late')
      await s.tick()
      expect(s.events()[0]?.event_json).toBe('')
      expect(s.eventBodies()[0]?.title).toBe('late')
    })
  })
})

describe('pr9 review relay', () => {
  // PR9 review: failing tests that drive the REAL WP3b modules through the REAL WP3 relay pipeline.
  // Run from a checkout of wp3b/integrations-batch2: copy to apps/relay/test/hooks/ and `pnpm vitest run <file>`.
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

  const withWork = (enabled: string[], opts: { fetch?: typeof fetch } = {}) =>
    setup({
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      random: () => 0,
      config: (c) => {
        c.threads.push(WORK_THREAD)
        c.work.thread = 'work'
        // biome-ignore lint/suspicious/noExplicitAny: test config
        c.work.enabled = enabled as any
      },
    })

  // F1 (BLOCKER): the vendor's signing secret is pasted into a `field` (stored in creds), but the relay hands verify()
  // only the relay-generated `whsec_` connection secret. A genuinely Slack-signed event is therefore always 401.
  describe('F1: vendor signing secrets never reach verify()', () => {
    it('Slack: an event signed with the pasted Signing Secret is accepted', async () => {
      const s = withWork(['slack'])
      const signing = '0123456789abcdef0123456789abcdef'
      const c = await s.create('slack', {
        fields: { signing_secret: signing },
      })
      const body = JSON.stringify({
        type: 'event_callback',
        team_id: 'T0EXAMPLE',
        event_id: 'Ev0EXAMPLE1',
        authorizations: [{ user_id: 'U0OWNER', is_bot: false }],
        event: {
          type: 'message',
          channel: 'D0EXAMPLE',
          channel_type: 'im',
          user: 'U0OTHER',
          text: 'hi',
          ts: '1761660000.0001',
        },
      })
      const ts = String(Math.floor(s.f.clock.now() / 1000))
      const sig = `v0=${createHmac('sha256', signing).update(`v0:${ts}:${body}`).digest('hex')}`
      const res = await s.post('slack', c.id, body, {
        'content-type': 'application/json',
        'x-slack-signature': sig,
        'x-slack-request-timestamp': ts,
      })
      expect(res.status).toBe(200) // actual: 401 signature_mismatch
    })

    it('Zoom: endpoint.url_validation answers with HMAC(pasted Secret Token, plainToken)', async () => {
      const s = withWork(['zoom'])
      const token = 'zoomsecrettokenEXAMPLE0001'
      const c = await s.create('zoom', { fields: { secret_token: token } })
      const plain = 'qgg8vlvZRS6UYooatFL8Aw'
      const res = await s.post(
        'zoom',
        c.id,
        JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: plain } }),
        {
          'content-type': 'application/json',
        },
      )
      expect(res.status).toBe(200)
      const j = (await res.json()) as { encryptedToken: string }
      expect(j.encryptedToken).toBe(createHmac('sha256', token).update(plain).digest('hex')) // actual: HMAC(whsec_…)
    })

    it('Stripe: an event signed with the pasted whsec_ signing secret is accepted', async () => {
      const s = setup({})
      const signing = 'whsec_EXAMPLEexampleEXAMPLEexample00'
      const c = await s.create('stripe', { fields: { signing_secret: signing } })
      const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid', created: 1761660000, data: { object: {} } })
      const t = String(Math.floor(s.f.clock.now() / 1000))
      const v1 = createHmac('sha256', signing).update(`${t}.${body}`).digest('hex')
      const res = await s.post('stripe', c.id, body, {
        'content-type': 'application/json',
        'stripe-signature': `t=${t},v1=${v1}`,
      })
      expect(res.status).toBe(200) // actual: 401
    })
  })
})

describe('filters security', () => {
  afterEach(() => resetAuthImplementation())

  describe('filters', () => {
    it('advanced rules: keep rescues, drop removes, first match wins, regexes cannot hurt', async () => {
      const s = setup()
      const c = await s.create('generic', {
        advanced: [
          { field: 'title', op: 'contains', value: 'spam', effect: 'drop' },
          { field: 'actor.name', op: 'in', value: ['Alex Example', 'Sam'], effect: 'keep' },
          { field: 'summary', op: 'matches', value: '(((', effect: 'drop' }, // invalid regex: never matches, never throws
          { field: 'kind', op: 'equals', value: 'generic.event', effect: 'keep' },
        ],
      })
      for (const [i, b] of [{ title: 'Buy spam now' }, { title: 'hello', actor: 'Sam' }, { title: 'plain' }].entries())
        await s.send('generic', c.id, c.secret, b, { id: `f${i}` })
      await s.drain()
      expect(s.eventBodies().map((e) => e.title)).toEqual(['hello', 'plain'])
      const got = (await (await s.api('GET', `/api/connections/${c.id}`)).json()) as {
        received_24h: number
        kept_24h: number
      }
      expect(got).toMatchObject({ received_24h: 3, kept_24h: 2 })
    })
  })

  describe('security', () => {
    it('push intents carry only a template and ids, never text from the event', async () => {
      const s = setup()
      const c = await s.create('generic')
      await s.send('generic', c.id, c.secret, {
        title: 'SECRET-TITLE-123',
        summary: 'SECRET-SUMMARY',
        actor: 'SECRET-SENDER',
        priority: 'high',
      })
      await s.drain()
      expect(s.f.push.intents.length).toBeGreaterThan(0)
      const blob = JSON.stringify(s.f.push.intents)
      expect(blob).not.toMatch(/SECRET/)
      for (const i of s.f.push.intents)
        expect(
          Object.keys(i).every((k) => ['template', 'thread_id', 'card_id', 'count', 'app_badge'].includes(k)),
        ).toBe(true)
    })

    it('logs hold no payload text, secrets, tokens or claim codes after a full run', async () => {
      const s = setup()
      const g = await s.create('generic')
      const m = await s.create('gmail')
      const claimed = (await (
        await s.app.request(`${s.f.services.env.PUBLIC_ORIGIN}/hook/gmail/${m.id}/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ claim_code: m.claim_code }),
        })
      ).json()) as { secret: string }
      await s.send('generic', g.id, g.secret, { title: 'LOG-CANARY-TITLE', summary: 'LOG-CANARY-SUMMARY' })
      await s.post('generic', g.id, '{"title":"LOG-CANARY-BAD"}', { authorization: 'Bearer wrong' })
      await s.post('generic', 'cn_zzzzzzzzzzzzzzzzzzzzzz', '{}')
      await s.api('POST', `/api/connections/${g.id}/rotate`, {})
      await s.drain()
      await s.tick()
      const logs = JSON.stringify(s.f.logs)
      for (const needle of ['LOG-CANARY', g.secret, claimed.secret, m.claim_code, 'whsec_'])
        expect(logs, needle).not.toContain(needle)
    })

    it('a hostile payload cannot set source, connection, thread or work on the event', async () => {
      const s = setup()
      const c = await s.create('generic')
      await s.send('generic', c.id, c.secret, {
        title: 't',
        source: 'slack',
        connection: 'cn_evil',
        thread: 'general',
        work: true,
      })
      await s.drain()
      const e = s.eventBodies()[0]
      expect(e).toMatchObject({ source: 'generic', connection: c.id, thread: 'inbox', work: false })
    })

    it('javascript: and data: urls never reach a frame', async () => {
      const s = setup()
      const c = await s.create('generic')
      await s.send('generic', c.id, c.secret, { title: 'a', url: 'javascript:alert(1)' }, { id: 'u1' })
      await s.send(
        'generic',
        c.id,
        c.secret,
        { title: 'b', url: 'data:text/html,<script>alert(1)</script>' },
        { id: 'u2' },
      )
      await s.drain()
      for (const fr of [...framesOf(s.f.bus.toBridgeLog, 'hook.event'), ...framesOf(s.f.bus.toAppsLog, 'inbox.item')]) {
        const url = (fr.event ?? fr.item).url
        expect(url).toBeUndefined()
      }
      expect(JSON.stringify(s.f.bus.toBridgeLog)).not.toMatch(/javascript:|data:text/)
    })
  })
})
