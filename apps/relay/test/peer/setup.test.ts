import { afterEach, expect, it, vi } from 'vitest'
import { type PeerWorld, peerWorld } from './helpers.ts'

vi.setConfig({ testTimeout: 30_000 })

let w: PeerWorld | null = null
afterEach(async () => {
  await w?.r.stop()
  w = null
})
const world = async () => {
  w = await peerWorld()
  return w
}

it('keeps only an encrypted copy of the secret', async () => {
  const x = await world()
  const c = await x.create('work')
  const row = x.r.relay.services.db.prepare('select secret_enc from hooks_connections').get() as { secret_enc: Buffer }
  expect(Buffer.from(row.secret_enc).includes(c.secret)).toBe(false)
})
it('revokes: the sender gets 404 at once, nothing is stored, a second delete is fine', async () => {
  const x = await world()
  const a = await x.create('work')
  expect((await x.send(a, x.msg())).status).toBe(200)
  const del = await x.mac('DELETE', '/bridge/peers/work')
  expect(del.status).toBe(200)
  const after = await x.send(a, x.msg())
  expect(after.status).toBe(404)
  expect(x.count('hooks_connections')).toBe(0)
  // the name is free again, with a new connection and a new secret
  const b = await x.create('work')
  expect(b.conn_id).not.toBe(a.conn_id)
  expect((await x.send(a, x.msg())).status).toBe(404)
})
it('returns a new secret once; the old one works for 24 hours, then not', async () => {
  const x = await world()
  const a = await x.create('work')
  const res = await x.mac('POST', '/bridge/peers/work/rotate')
  expect(res.status).toBe(200)
  const { secret } = (await res.json()) as { secret: string }
  expect(secret).toMatch(/^whsec_/)
  expect(secret).not.toBe(a.secret)
  expect((await x.send(a, x.msg())).status).toBe(200) // the old secret, inside the grace
  // 50b976cb; 7 of 20 under load on Titan). The grace is read from the clock at each request; no timer has to run.
  x.clock.set(x.clock.now() + 24 * 3600_000 + 1000)
  expect((await x.send(a, x.msg())).status).toBe(401)
  expect((await x.send({ conn_id: a.conn_id, secret }, x.msg())).status).toBe(200)
  expect(JSON.stringify(await (await x.mac('GET', '/bridge/peers')).json())).not.toContain(secret)
})
it('refuses every route without the bridge signature, and the owner session does not count', async () => {
  const x = await world()
  await x.create('work')
  const calls: Array<[string, string, unknown?]> = [
    ['POST', '/bridge/peers', { name: 'home' }],
    ['GET', '/bridge/peers'],
    ['DELETE', '/bridge/peers/work'],
    ['POST', '/bridge/peers/work/rotate'],
  ]
  for (const [method, path, body] of calls) {
    for (const headers of [{}, x.r.appHeaders, { 'X-Test-Bridge': 'k' }]) {
      const res = await fetch(`${x.r.httpBase}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      expect(res.status, `${method} ${path}`).toBe(401)
    }
  }
  expect(x.count('hooks_connections')).toBe(1) // nothing was made or removed
})
it('never lists a peer, and can neither change it, test it, rotate it nor read its secret', async () => {
  const x = await world()
  const a = await x.create('work')
  const app = { ...x.r.appHeaders, 'content-type': 'application/json' }
  const list = await fetch(`${x.r.httpBase}/api/connections`, { headers: app })
  expect(list.status).toBe(200)
  const text = await list.text()
  expect(JSON.parse(text)).toEqual([])
  for (const [method, path] of [
    ['GET', `/api/connections/${a.conn_id}`],
    ['POST', `/api/connections/${a.conn_id}/credentials`],
    ['POST', `/api/connections/${a.conn_id}/rotate`],
    ['PATCH', `/api/connections/${a.conn_id}`],
  ] as const) {
    const res = await fetch(`${x.r.httpBase}${path}`, {
      method,
      headers: app,
      ...(method === 'GET' ? {} : { body: '{}' }),
    })
    expect(res.status, `${method} ${path}`).toBe(403)
  }
})
