import type { PeerMessageT } from '@talos-app/protocol'
import { waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { silentBridge } from '../core/helpers.ts'
import { type PeerWorld, peerWorld } from './helpers.ts'

vi.setConfig({ testTimeout: 30_000 })

let w: PeerWorld | null = null
afterEach(async () => {
  await w?.r.stop()
  w = null
})
const world = async (env: Record<string, string> = {}) => {
  w = await peerWorld(env)
  return w
}
const frames = (b: Awaited<ReturnType<typeof silentBridge>>) => b.received.filter((f) => f.type === 'peer.message')
const err = async (res: Response) => ((await res.json()) as { error?: string }).error

it('a bad signature: 401, and counted in the bad-signature bucket (21st in a minute: 429)', async () => {
  const x = await world()
  const c = await x.create('work')
  const other = 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
  const codes: number[] = []
  for (let i = 0; i < 21; i++) codes.push((await x.send(c, x.msg(), { secret: other })).status)
  expect(codes.slice(0, 20).every((s) => s === 401)).toBe(true)
  expect(codes[20]).toBe(429)
  // a real sender is not charged for the junk: its verified message still lands
  expect((await x.send(c, x.msg())).status).toBe(200)
  expect(x.count('core_events')).toBe(1)
})
it("the dedupe key is the connection's own: another peer may use the same id", async () => {
  const x = await world()
  const a = await x.create('work')
  const h = await x.create('home')
  const m = x.msg()
  expect((await x.send(a, m)).status).toBe(200)
  expect((await x.send(a, m)).status).toBe(200)
  expect((await x.send(h, m)).status).toBe(200)
  expect(x.count('core_events')).toBe(2)
})
it('accepts daily_cap messages a UTC day and answers 429 daily_cap on the next', async () => {
  const x = await world()
  const c = await x.create('work', 3)
  for (let i = 0; i < 3; i++) expect((await x.send(c, x.msg())).status).toBe(200)
  const fourth = x.msg()
  const res = await x.send(c, fourth)
  expect(res.status).toBe(429)
  expect(await err(res)).toBe('daily_cap')
  expect(x.count('core_events')).toBe(3)
  // the sender's retry lands tomorrow: the refused id was never recorded as seen
  x.clock.set(x.clock.now() + 12 * 3600_000) // moved, not replayed (setup.test.ts, the rotate test)
  expect((await x.send(c, fourth)).status).toBe(200)
  expect(x.count('core_events')).toBe(4)
})
it('a `peer` connection the bridge route did not make is refused like an unknown one', async () => {
  const x = await world()
  const rt = (await import('../../src/hooks/runtime.ts')).runtimeFor(x.r.relay.services)
  const { insertConn } = await import('../../src/hooks/store.ts')
  const made = insertConn(rt, {
    integration: 'peer',
    name: 'work',
    thread: 'inbox',
    filters: {},
    advanced: [],
    extra: {},
    creds: {},
  })
  const res = await x.send({ conn_id: made.id, secret: made.secret }, x.msg())
  expect(res.status).toBe(404)
  expect(x.count('core_events')).toBe(0)
  expect(x.count('hooks_dedup')).toBe(0)
})
it('a message that lands while the bridge is away is delivered once on reconnect, and not again after the ack', async () => {
  const x = await world()
  const c = await x.create('work')
  const m = x.msg({ from: 'someone-else', text: 'run the report' })
  expect(x.r.runtime.hub.bridgeOnline()).toBe(false)
  expect((await x.send(c, m)).status).toBe(200)
  expect((await x.send(c, m)).status).toBe(200)
  expect(x.storedTypes()).toEqual(['peer.message'])
  expect(x.count('hooks_inbound')).toBe(0)
  const rows = x.r.relay.services.db.prepare('select body, audience from core_events').get() as {
    body: Buffer
    audience: string
  }
  expect(rows.audience).toBe('bridge')
  expect(rows.body.includes(m.text)).toBe(false)
  expect(JSON.stringify(x.r.relay.services.db.prepare('select * from hooks_deliveries').all())).not.toContain(m.text)
  const b = await silentBridge(x.r, x.r.bridgeKey, 0, ['peer/1'])
  await waitFor(() => frames(b).length >= 1, 10_000, 'peer.message on reconnect')
  expect(frames(b)[0]?.peer).toBe('work')
  await b.sync()
  expect(frames(b)).toHaveLength(1)
  const id = (frames(b)[0] as { id: string }).id
  expect((frames(b)[0] as { msg: PeerMessageT }).msg).toEqual(m)
  b.ack(id, 'delivered')
  b.ack(id, 'consumed')
  await b.sync()
  expect(x.count('core_events')).toBe(0)
  expect(x.count('core_outbox')).toBe(0)
  await b.close()
  const again = await silentBridge(x.r, x.r.bridgeKey, 0, ['peer/1'])
  await again.sync()
  expect(frames(again)).toHaveLength(0)
  await again.close()
})
it("rolls the seen mark and the count back with the frame, so the sender's retry is stored, not dropped as a duplicate", async () => {
  const x = await world()
  const c = await x.create('work', 1)
  const hub = x.r.runtime.hub
  const real = hub.toBridge.bind(hub)
  const spy = vi.spyOn(hub, 'toBridge').mockImplementationOnce(async (_f, opts) => {
    x.r.runtime.store.db.transaction(() => {
      ;(opts as { alsoWrite?: () => void }).alsoWrite?.()
      throw new Error('disk full')
    })()
    return { queued: false }
  })
  const m = x.msg()
  const first = await x.send(c, m)
  expect(first.status).toBeGreaterThanOrEqual(500)
  expect(x.count('hooks_dedup')).toBe(0)
  expect(x.count('core_events')).toBe(0)
  spy.mockImplementation(real)
  expect((await x.send(c, m)).status).toBe(200) // the cap of 1 was not spent by the failure
  expect(x.count('core_events')).toBe(1)
})
for (const how of ['the Mac route', 'the app delete'] as const)
  it(`${how}: a queued frame is never delivered after the revoke`, async () => {
    const x = await world()
    const c = await x.create('work')
    const keep = await x.create('home')
    await x.send(c, x.msg())
    await x.send(keep, x.msg())
    expect(x.count('core_events')).toBe(2)
    const res =
      how === 'the Mac route'
        ? await x.mac('DELETE', '/bridge/peers/work')
        : await fetch(`${x.r.httpBase}/api/connections/${c.conn_id}`, {
            method: 'DELETE',
            headers: { ...x.r.appHeaders, 'content-type': 'application/json' },
          })
    expect(res.status).toBeLessThan(300)
    const b = await silentBridge(x.r, x.r.bridgeKey, 0, ['peer/1'])
    await waitFor(() => frames(b).length >= 1, 10_000, 'the other peer')
    await b.sync()
    expect(frames(b).map((f) => f.peer)).toEqual(['home'])
    await b.close()
  })
it('a body over the peer envelope limit is 413 and nothing is stored', async () => {
  const x = await world()
  const c = await x.create('work')
  const res = await x.send(c, 'x'.repeat(8192 * 6 + 4 * 1024 + 1), { id: 'msg_01HZX3K9M2Q4R5T6V7W8Y9ABCD' })
  expect(res.status).toBe(413)
  expect(x.count('core_events')).toBe(0)
})
it('a header id that is not the body id: 400 id_mismatch, nothing stored', async () => {
  const x = await world()
  const c = await x.create('work')
  const res = await x.send(c, x.msg(), { id: x.msg().id })
  expect(res.status).toBe(400)
  expect(await err(res)).toBe('id_mismatch')
  expect(x.count('core_events')).toBe(0)
  expect(x.count('hooks_dedup')).toBe(0)
})
it('a peer row that is not active answers 404, never an unsigned 200', async () => {
  const x = await world()
  const c = await x.create('work')
  x.r.relay.services.db.prepare("update hooks_connections set status = 'paused'").run()
  const res = await fetch(`${x.r.httpBase}/hook/peer/${c.conn_id}`, { method: 'POST', body: '{}' })
  expect(res.status).toBe(404)
  expect((await x.send(c, x.msg())).status).toBe(404)
})
