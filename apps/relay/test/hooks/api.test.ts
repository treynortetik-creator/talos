import { routes, signBridgeHttp } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/routes.ts'
import { afterEachReset, makeHarness, ORIGIN } from '../auth/helpers.ts'
import { setup } from './harness.ts'

afterEach(afterEachReset)

describe('catalog and connections API', () => {
  it('needs a session', async () => {
    const s = setup()
    for (const route of [routes.catalog, routes.connectionsList, routes.connectionCreate, routes.inboxList]) {
      const res = await s.app.request(s.f.services.env.PUBLIC_ORIGIN + route.path, { method: route.method })
      expect(res.status, `${route.method} ${route.path}`).toBe(401)
    }
  })

  it('creates a connection: the secret is shown once, never again', async () => {
    const s = setup()
    const made = await s.create('generic')
    expect(made.secret).toMatch(/^whsec_/)
    for (const path of [`/api/connections/${made.id}`, '/api/connections'])
      expect(JSON.stringify(await (await s.api('GET', path)).json())).not.toContain(made.secret)
    const row = s.f.db.prepare('select secret_enc from hooks_connections').get() as { secret_enc: Buffer }
    expect(row.secret_enc.includes(made.secret)).toBe(false)
  })

  it('deletes a connection with everything that belongs to it, and its hook URL goes dead', async () => {
    const s = setup()
    const c = await s.create('generic')
    await s.send('generic', c.id, c.secret, { title: 'x' })
    await s.drain()
    expect((await s.api('DELETE', `/api/connections/${c.id}`)).status).toBe(204)
    expect(s.count('hooks_events')).toBe(1)
    expect((await s.send('generic', c.id, c.secret, { title: 'again' })).status).toBe(404)
  })

  it('removing a device also pauses the connections it set up', async () => {
    const h = await makeHarness()
    const app = buildApp(h.fake.services)
    const phone = await h.loginPinned()
    const device = h.state.core.devices()[0]?.id
    const other = await h.loginPinned()
    const path = '/api/connections'
    const send = (method: string, p: string, body: unknown, Cookie: string) =>
      app.request(p, {
        method,
        headers: { Origin: ORIGIN, 'X-Talos-CSRF': '1', 'Content-Type': 'application/json', Cookie },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      })
    const create = async (cookie: string, name: string) =>
      (await send('POST', path, { integration: 'generic', name }, cookie)).json() as Promise<{ id: string }>
    const paused = async () =>
      routes.connectionsList.res
        .parse(await (await send('GET', path, null, other)).json())
        .filter((c) => c.status === 'paused' && c.paused_by_device_removal)
        .map((c) => c.name)
        .sort()
    await create(phone, 'First')
    const renewed = await create(other, 'Second')
    await create(other, 'Third')
    expect((await send('POST', `${path}/${renewed.id}/rotate`, {}, phone)).status).toBe(200)
    expect((await send('POST', `/api/devices/${device}/revoke`, {}, other)).status).toBe(204)
    expect(await paused()).toEqual(['First', 'Second'])
    expect((await send('PATCH', `${path}/${renewed.id}`, { status: 'active' }, other)).status).toBe(200)
    // the Mac names a removed device again at each connect: what was switched on since stays on
    const again = `/bridge/devices/${device}/revoke`
    const signed = { ...h.bridgeKey, method: 'POST', pathWithQuery: again, body: '{}' }
    const Authorization = await signBridgeHttp({ ...signed, ts: Math.floor(h.fake.clock.now() / 1000) })
    expect((await app.request(again, { method: 'POST', headers: { Authorization }, body: '{}' })).status).toBe(200)
    expect(await paused()).toEqual(['First'])
  })

  it('the old secret keeps working for 24 hours, the new one works at once', async () => {
    const s = setup()
    const c = await s.create('generic')
    const rotated = (await (await s.api('POST', `/api/connections/${c.id}/rotate`, {})).json()) as { secret: string }
    expect(rotated.secret).not.toBe(c.secret)
    expect((await s.send('generic', c.id, rotated.secret, { title: 'new' }, { id: 'n1' })).status).toBe(200)
    expect((await s.send('generic', c.id, c.secret, { title: 'old' }, { id: 'o1' })).status).toBe(200)
    s.f.clock.advance(24 * 3600_000 + 1000)
    expect((await s.send('generic', c.id, c.secret, { title: 'old again' }, { id: 'o2' })).status).toBe(401)
  })
})

describe('Apps Script claim', () => {
  const claim = (s: ReturnType<typeof setup>, id: string, code: string) =>
    s.post('gmail', `${id}/claim`, JSON.stringify({ claim_code: code }), { 'content-type': 'application/json' })

  it('the code works once, then 410, and the secret it returns signs real deliveries', async () => {
    const s = setup()
    const c = await s.create('gmail')
    expect((await claim(s, c.id, 'x'.repeat(4096))).status).toBe(413)
    const first = await claim(s, c.id, c.claim_code)
    expect(first.status).toBe(200)
    const { secret } = (await first.json()) as { secret: string }
    expect(secret).toMatch(/^whsec_/)
    expect((await claim(s, c.id, c.claim_code)).status).toBe(410)
    const body = { v: 1, items: [{ message_id: 'x1', subject: 'hi', from: 'a@example.com', text: 't' }] }
    expect((await s.send('gmail', c.id, secret, body, { id: 'gm_1' })).status).toBe(200)
  })

  it('a wrong code is refused, five wrong codes burn the real one', async () => {
    const s = setup()
    const c = await s.create('gmail')
    for (let i = 0; i < 5; i++) expect((await claim(s, c.id, `wrong${i}`)).status).toBe(401)
    expect((await claim(s, c.id, c.claim_code)).status).toBe(410)
  })

  it('the code expires after 30 minutes', async () => {
    const s = setup()
    const c = await s.create('gmail')
    s.f.clock.advance(31 * 60_000)
    expect((await claim(s, c.id, c.claim_code)).status).toBe(410)
  })
})

describe('credentials', () => {
  it('stores secret fields encrypted ', async () => {
    const s = setup({ fetch: (async () => new Response('[]', { status: 200 })) as typeof fetch })
    const c = await s.create('github')
    const token = 'ghp_exampletoken0000000000000000000000'
    const ok = await (await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { token } })).json()
    expect(ok).toMatchObject({ ok: true })
    const blob = s.f.db.prepare('select creds_enc from hooks_connections').get() as { creds_enc: Buffer }
    expect(Buffer.from(blob.creds_enc).includes(Buffer.from(token))).toBe(false)
    expect(JSON.stringify(await (await s.api('GET', `/api/connections/${c.id}`)).json())).not.toContain(token)
  })
  it('a failing first poll says why, and never shows the token', async () => {
    const token = 'ghp_exampletoken0000000000000000000000'
    const down = async () => {
      throw new Error(`could not reach GitHub with ${token}`)
    }
    const s = setup({ fetch: down as typeof fetch })
    const c = await s.create('github')
    const res = await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { token } })
    const said = await res.text()
    expect(said).toContain('GitHub')
    expect(said).not.toContain(token)
  })
})
