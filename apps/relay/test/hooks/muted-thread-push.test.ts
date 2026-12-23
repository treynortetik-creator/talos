import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { CorePush, NoopTransport } from '../../src/core/push.ts'
import { framesOf, setup } from './harness.ts'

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
  it('control: by day a muted thread rings nothing', async () => {
    const s = setup({ config: (c) => void c.threads.push(thread('builds', 'off') as never) })
    const t = withRealPush(s)
    const c = await s.create('generic', { thread: 'builds' })
    await s.send('generic', c.id, c.secret, { title: 'nightly', priority: 'high' })
    await s.drain()
    expect(t.sent).toEqual([])
  })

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
