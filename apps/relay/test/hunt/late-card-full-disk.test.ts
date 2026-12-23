// The 15 s wait of a late card (core/late-cards.ts) ends in a timer, and ending it tidies the "push owed" mark in the database.
// On a full volume that delete throws, a throw in a timer is an uncaught exception, and the relay's fatal handler exits.
import type { AgentConfigT } from '@talos-app/protocol'
import { type FakeBridge, fakeClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { HOLD_MS } from '../../src/core/late-cards.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

const T0 = Date.parse('2026-11-13T17:00:00.000Z')
const MIN = 60_000
let r: TestRelay
afterEach(() => r.stop())

it('a late card whose owed mark cannot be tidied still rings, and the timer throws nothing', async () => {
  const clock = fakeClock(new Date(T0).toISOString())
  r = await startTestRelay({ clock })
  r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/hunt', keys: { p256dh: 'a', auth: 'b' } })
  const b: FakeBridge = await kit(r).bridge({ autoReply: false }).connect()
  const config = {
    ...DEFAULT_AGENT_CONFIG,
    timezone: 'Etc/UTC',
    quiet_window: { start: '03:00', end: '04:00' },
    rev: 2,
  }
  b.send({ type: 'config.sync', config: config as AgentConfigT, rev: 2 })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === 2, 3000, 'config')
  // the Mac never answers the ping, so the wait ends in the relay's own timer
  const send = b.send.bind(b)
  b.send = ((f: Parameters<typeof send>[0]) => (f.type === 'pong' ? undefined : send(f))) as typeof b.send
  const c = b.createCard({
    thread_id: 'general',
    title: 'Send the reply',
    created_at: new Date(T0 - 25 * MIN).toISOString(),
    expires_at: new Date(T0 + 600 * MIN).toISOString(),
  } as never)
  await waitFor(() => r.runtime.store.getCard(c.id) !== null, 3000, 'card')
  await sleep(t(100))
  const { db } = r.runtime.store
  db.exec(
    `create temp trigger full_disk before delete on core_state begin select raise(abort, 'database or disk is full'); end`,
  )
  expect(() => clock.advance(HOLD_MS)).not.toThrow() // in the real relay a throw here ends the process
  await waitFor(() => r.transport.sent.length === 1, 3000, 'push')
  expect(r.transport.sent.map((s) => s.payload.notification.body)).toEqual(['Needs you in General'])
  db.exec('drop trigger full_disk') // the mark stays owed: the card reminder may ring once more, never zero times
  await b.close()
})
