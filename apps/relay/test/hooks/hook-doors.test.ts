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
import { createTestAuth } from '../helpers/test-auth.ts'
import { framesOf, type Loose, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { onTestFinished } from 'vitest'
import { openDatabase } from '../../src/core/db.ts'
import { HOOK_READS_MAX, hookGate } from '../../src/core/upload-gate.ts'

it('busy hook reads reject large requests and allow retry once space is free', async () => {
  const s = setup()
  const c = await s.create('generic')
  const gate = hookGate(s.f.services)
  const slots = Array.from({ length: HOOK_READS_MAX }, (_, i) => gate.enter(`ip${i}`))
  const send = () => s.send('generic', c.id, c.secret, { title: 'hi', extra: 'x'.repeat(70000) })
  expect((await send()).status).toBe(429)
  slots[0]?.()
  expect((await send()).status).toBe(200)
})
it('one connection far over its own limit does not use up the relay-wide budget for the others', async () => {
  const s = setup()
  const limiter = new RateLimiter(s.f.clock)
  setAuthImplementation(
    {
      ...createTestAuth(),
      takeRate: (_c, name, key) => limiter.take(name, key ?? '198.51.100.1'),
      giveRate: (_c, name, key) => limiter.give(name, key ?? '198.51.100.1'),
    },
    { test: true },
  )
  const a = await s.create('generic')
  const b = await s.create('generic', { name: 'other' })
  for (let i = 0; i < 120; i++) limiter.take('hook_conn', a.id)
  for (let i = 0; i < 599; i++) limiter.take('hook', 'x')
  for (let i = 0; i < 119; i++) limiter.take('hook_conn', b.id)
  expect((await s.post('generic', b.id, '{}')).status).toBe(401)
  expect((await s.send('generic', a.id, a.secret, { title: 'a', id: 'n' })).status).toBe(429)
  const r = await s.send('generic', b.id, b.secret, { title: 'quiet', id: 'q1' })
  expect(r.status).toBe(200)
})
describe('events sealed at rest', () => {
  // Inbox and webhook event text is encrypted at rest, and rows from before that stay readable and get sealed.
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

  it('the database file and its write-ahead log hold no readable event text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hook-'))
    const db = openDatabase(dir)
    onTestFinished(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const rt = runtimeFor({ ...setup().f.services, db })
    db.transaction(() => storeEvents(rt, [{ event: sample(`${MARK}-file`) as never, rawId: null }]))()
    db.pragma('wal_checkpoint(FULL)')
    const hits = readdirSync(dir)
      .filter((f) => f.startsWith('relay.sqlite'))
      .filter((f) => readFileSync(join(dir, f)).includes(MARK))
    expect(listInbox(rt, 'priority').items[0]?.title).toBe(`${MARK}-file`)
    expect(hits).toEqual([])
  })

  it('legacy events remain readable after sealing only under their original ID', () => {
    const s = setup()
    const id = legacyRow(s, `${MARK}-old`)
    expect(listInbox(s.rt, 'priority').items.map((i) => i.title)).toEqual([`${MARK}-old`])
    expect(sealLegacyEvents(s.f.services)).toBe(1)
    const [row] = s.events()
    expect(row).toMatchObject({ event_id: id, event_json: '' })
    expect(JSON.stringify(row)).not.toContain(MARK)
    expect(listInbox(s.rt, 'priority').items.map((i) => i.title)).toEqual([`${MARK}-old`])
    s.f.db.prepare('update hooks_events set event_id = ?').run(newId('e'))
    expect(listInbox(s.rt, 'priority').items).toHaveLength(0)
  })
})
it('Zoom: endpoint.url_validation answers with HMAC(pasted Secret Token, plainToken)', async () => {
  const s = setup({
    config: (c) => {
      c.work.enabled = ['zoom']
    },
  })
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
describe('filters security', () => {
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
      url: 'javascript:alert(1)',
    })
    await s.drain()
    const e = s.eventBodies()[0]
    expect(e).toMatchObject({ source: 'generic', connection: c.id, thread: 'inbox', work: false })
    for (const fr of [...framesOf(s.f.bus.toBridgeLog, 'hook.event'), ...framesOf(s.f.bus.toAppsLog, 'inbox.item')]) {
      const url = (fr.event ?? fr.item).url
      expect(url).toBeUndefined()
    }
    expect(JSON.stringify(s.f.bus.toBridgeLog)).not.toMatch(/javascript:|data:text/)
  })
})
