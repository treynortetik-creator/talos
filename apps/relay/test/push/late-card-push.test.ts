// Cards the Mac made while it had no internet. After the outage flushOutbox (apps/bridge transport.ts) sends the queued
// card.create and card.update in order, a moment apart: a card that is over by then must not ring the phone, and one that is
// still open must. Real relay (core/late-cards.ts), recording push transport.
import type { AgentConfigT } from '@talos-app/protocol'
import { type FakeBridge, type FakeClock, fakeClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { HOLD_MS } from '../../src/core/late-cards.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { advance, kit } from '../core/helpers.ts'

const T0 = Date.parse('2026-11-13T17:00:00.000Z')
const MIN = 60_000
let r: TestRelay
let clock: FakeClock
afterEach(() => r.stop())

async function start() {
  clock = fakeClock(new Date(T0).toISOString())
  r = await startTestRelay({ clock })
  r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/hunt', keys: { p256dh: 'a', auth: 'b' } })
  const b = await kit(r).bridge({ autoReply: false }).connect()
  const config = {
    ...DEFAULT_AGENT_CONFIG,
    timezone: 'Etc/UTC',
    quiet_window: { start: '03:00', end: '04:00' },
    rev: 2,
  }
  b.send({ type: 'config.sync', config: config as AgentConfigT, rev: 2 })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === 2, 3000, 'config')
  return b
}
const card = (made: number, dies: number) =>
  ({
    thread_id: 'general',
    title: 'Send the reply',
    created_at: new Date(T0 + made * MIN).toISOString(),
    expires_at: new Date(T0 + dies * MIN).toISOString(),
  }) as never
/** The Mac takes the relay's pings but its answers never arrive: the link died right after the card was sent. */
function losePongs(b: FakeBridge) {
  const send = b.send.bind(b)
  b.send = ((f: Parameters<typeof send>[0]) => (f.type === 'pong' ? undefined : send(f))) as typeof b.send
}
const stored = (id: string) => waitFor(() => r.runtime.store.getCard(id) !== null, 3000, 'card')
const bodies = () => r.transport.sent.map((s) => s.payload.notification.body)

it('a card that ran out during the outage does not ring', async () => {
  const b = await start()
  const c = b.createCard(card(-25, -15))
  await waitFor(() => r.runtime.store.getCard(c.id) !== null, 3000, 'card')
  await sleep(t(100))
  expect(r.runtime.store.openCards(T0)).toEqual([])
  expect(bodies()).toEqual([])
  await b.close()
})

it('a card closed on the Mac during the outage does not ring', async () => {
  const b = await start()
  const c = b.createCard(card(-25, 600))
  b.send({ type: 'card.update', card_id: c.id, state: 'expired', reason: 'expired' } as never)
  await waitFor(() => r.runtime.store.getCard(c.id)?.state === 'expired', 3000, 'card closed')
  await sleep(t(100))
  expect(bodies()).toEqual([])
  await b.close()
})

it('of several waiting cards, only the ones still open ring, once each', async () => {
  const b = await start()
  const cards = [card(-30, 600), card(-29, -10), card(-28, 600), card(-27, 600)].map((c) => b.createCard(c))
  b.send({ type: 'card.update', card_id: cards[0]?.id, state: 'expired', reason: 'expired' } as never)
  // an explanation leaves the card open
  b.send({
    type: 'card.update',
    card_id: cards[2]?.id,
    state: 'pending',
    explain: { status: 'unavailable' },
  } as never)
  await waitFor(() => r.transport.sent.length === 2, 3000, 'two pushes')
  await sleep(t(100))
  expect(r.transport.sent.map((s) => s.payload.talos.card_id)).toEqual([cards[2]?.id, cards[3]?.id])
  await b.close()
})

it('a late card that is still open rings even when the Mac never answers, once', async () => {
  const b = await start()
  losePongs(b)
  await stored(b.createCard(card(-25, 600)).id)
  await sleep(t(100))
  expect(bodies()).toEqual([])
  clock.advance(HOLD_MS)
  await waitFor(() => bodies().length === 1, 3000, 'push')
  await advance(clock, 3 * MIN)
  expect(bodies().filter((x) => x === 'Needs you in General')).toHaveLength(1)
  await b.close()
})

it('a late card still rings when the relay restarts during the wait', async () => {
  const b = await start()
  losePongs(b)
  await stored(b.createCard(card(-25, 600)).id)
  await r.stopKeepData()
  expect(bodies()).toEqual([])
  r = await startTestRelay({ clock, dir: r.dir, bridgeKey: r.bridgeKey })
  await advance(clock, 2 * MIN)
  await waitFor(() => bodies().includes('Needs you in General'), 3000, 'push after the restart')
  await advance(clock, 3 * MIN)
  expect(bodies().filter((x) => x === 'Needs you in General')).toHaveLength(1)
})
