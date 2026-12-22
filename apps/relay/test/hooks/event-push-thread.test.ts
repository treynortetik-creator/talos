import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { CorePush, NoopTransport } from '../../src/core/push.ts'
import { framesOf, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

type Notify = 'all' | 'needs_you' | 'off'
type Priority = 'high' | 'normal' | 'low'

const thread = (id: string, notify: Notify) => ({
  id,
  name: id,
  kind: 'agent',
  order: 9,
  notify,
  archived: false,
  created_at: '2026-10-01T00:00:00.000Z',
})

/**
 * One event per entry, each from its own connection and thread, all waiting in the same delivery pass. The real rules
 * (CorePush) sit behind the fake services, so the per-thread setting decides as it does in the relay.
 */
async function onePass(events: Array<{ id: string; notify: Notify; priority: Priority }>) {
  const s = setup({
    autoProcess: false,
    config: (c) => void c.threads.push(...events.map((e) => thread(e.id, e.notify) as never)),
  })
  const transport = new NoopTransport()
  const store = {
    listSubs: () => [{ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } }],
    listPushDevices: () => [],
    openCards: () => [],
    unreadByThread: () => ({}),
    pushRef: () => 'ref',
    getState: () => null,
    setState: () => undefined,
    deleteState: () => undefined,
  }
  s.f.services.push = new CorePush({
    store: store as never,
    clock: s.f.services.clock,
    log: s.f.services.log,
    transport,
    config: () => s.f.services.agentConfig(),
  }) as never
  for (const e of events) {
    const c = await s.create('generic', { thread: e.id })
    await s.send('generic', c.id, c.secret, { title: e.id, priority: e.priority })
  }
  await s.tick()
  // The agent gets every event, whatever rings.
  expect(framesOf(s.f.bus.toBridgeLog, 'hook.event').map((f) => f.event.title)).toEqual(events.map((e) => e.id))
  return transport.sent.map((x) => x.payload.talos.thread_id)
}

describe('which thread the push for a delivery pass is about', () => {
  it.each(['off', 'needs_you'] as const)(
    'a first thread set to "%s" does not swallow the push of the next thread',
    async (notify) => {
      expect(
        await onePass([
          { id: 'builds', notify, priority: 'high' },
          { id: 'family', notify: 'all', priority: 'high' },
        ]),
      ).toEqual(['family'])
    },
  )

  it('still sends one push per pass, for the first event whose thread allows it', async () => {
    expect(
      await onePass([
        { id: 'builds', notify: 'off', priority: 'high' },
        { id: 'family', notify: 'all', priority: 'normal' },
        { id: 'school', notify: 'all', priority: 'high' },
      ]),
    ).toEqual(['family'])
  })

  it('rings nothing when no event may ring: muted, needs-you-only or low priority', async () => {
    expect(
      await onePass([
        { id: 'builds', notify: 'off', priority: 'high' },
        { id: 'errands', notify: 'needs_you', priority: 'high' },
        { id: 'family', notify: 'all', priority: 'low' },
      ]),
    ).toEqual([])
  })
})
