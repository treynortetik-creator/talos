import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { FrameRejected } from '../../src/core/hub.ts'
import { setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const ID = '01JBF3WA0H1J2K3M4N5P6Q7R8S'
const upd = (over: Record<string, unknown>) => ({
  v: 1,
  type: 'inbox.update',
  id: ID,
  ts: '2026-10-28T15:00:00.000Z',
  ...over,
})

/** An app change that applies to nothing is refused (the hub turns this into an error frame), never acked as done. */
const refused = (s: ReturnType<typeof setup>, frame: Record<string, unknown>) =>
  expect(s.f.bus.injectAppFrame(frame)).rejects.toBeInstanceOf(FrameRejected)

async function seed(s: ReturnType<typeof setup>, items: Array<{ title: string; priority: 'high' | 'normal' | 'low' }>) {
  const c = await s.create('generic')
  for (const [i, it] of items.entries()) {
    s.f.clock.advance(1000)
    await s.send('generic', c.id, c.secret, { ...it, ts: new Date(s.f.clock.now()).toISOString() }, { id: `i${i}` })
  }
  await s.drain()
  return c
}

it('the agent can add a summary and a card; the app cannot', async () => {
  const s = setup()
  await seed(s, [{ title: 'a', priority: 'high' }])
  const eventId = s.events()[0]?.event_id
  const card = 'c_01JBF3WB0H1J2K3M4N5P6Q7R8S'
  await refused(s, upd({ event_id: eventId, agent_summary: 'forged', card_id: card }))
  expect(s.events()[0]).toMatchObject({ agent_summary: null, card_id: null })
  await s.f.bus.injectBridgeFrame(
    upd({ event_id: eventId, agent_summary: 'Invoice due Friday', card_id: card, priority: 'low' }),
  )
  expect(s.events()[0]).toMatchObject({ agent_summary: 'Invoice due Friday', card_id: card, priority: 'low' })
})

describe('bridge routes', () => {
  const hdr = { 'x-test-bridge': 'k' }

  it('serves the decrypted raw payload to the bridge only', async () => {
    const s = setup()
    const c = await s.create('generic')
    const body = JSON.stringify({ title: 'raw-marker', extra: { nested: [1, 2, 3] } })
    await s.send('generic', c.id, c.secret, body)
    await s.drain()
    const eventId = s.events()[0]?.event_id
    const url = `${s.f.services.env.PUBLIC_ORIGIN}/bridge/raw/${eventId}`
    expect((await s.app.request(url)).status).toBe(401)
    const ok = await s.app.request(url, { headers: hdr })
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe(body)
    expect(ok.headers.get('content-type')).toBe('application/octet-stream')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('the session cookie is not enough for bridge routes', async () => {
    const s = setup()
    const res = await s.app.request(`${s.f.services.env.PUBLIC_ORIGIN}/bridge/digest`, {
      headers: { 'x-test-session': 'none' },
    })
    expect(res.status).toBe(401)
  })
})
