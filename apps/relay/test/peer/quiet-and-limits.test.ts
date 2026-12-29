import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { framesOf, type Loose, setup } from '../hooks/harness.ts'

afterEach(() => resetAuthImplementation())

const quiet = (c: { quiet_window: { start: string; end: string } | null; timezone: string }) => {
  c.quiet_window = { start: '22:00', end: '07:00' }
  c.timezone = 'UTC'
}
const MAC = { 'x-test-bridge': 'key' }
const ID = 'msg_01HZX3K9M2Q4R5T6V7W8Y9ABCD'
const body = (over: Record<string, unknown> = {}) => ({
  v: 1,
  id: ID,
  from: 'home',
  text: 'hello',
  chain: 0,
  from_peer_task: false,
  sent_at: '2026-10-28T23:30:00.000Z',
  ...over,
})
async function made(s: ReturnType<typeof setup>): Promise<{ id: string; secret: string }> {
  const res = await s.api('POST', '/bridge/peers', { name: 'work' }, MAC)
  expect(res.status).toBe(201)
  const j = (await res.json()) as Loose
  return { id: j.conn_id, secret: j.secret }
}

describe('quiet hours', () => {
  it('a peer message goes to the bridge at once: no digest, no push, nothing for the apps', async () => {
    const s = setup({ config: quiet })
    const c = await made(s)
    s.f.clock.set(Date.parse('2026-10-28T23:30:00Z')) // inside the window
    expect((await s.send('peer', c.id, c.secret, body(), { id: ID })).status).toBe(200)
    await s.drain()
    expect(framesOf(s.f.bus.toBridgeLog, 'peer.message')).toHaveLength(1)
    expect(s.f.bus.toAppsLog).toHaveLength(0)
    expect(s.f.push.intents).toEqual([])
    const f = framesOf(s.f.bus.toBridgeLog, 'peer.message')[0] as Loose
    expect(s.f.bus.toBridgeLog[0]?.opts).toMatchObject({ durable: true })
    expect(f.peer).toBe('work')
  })
})
