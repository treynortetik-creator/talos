// The Mac keeps an unacked reply or card in its outbox for a month or more and resends it with the same frame id. The
// relay has to know that id however late it comes, or the owner gets the message and its push a second time (#1596).
import { newUlid } from '@talos-app/protocol'
import { buildCard, fakeClock, mkFrame, sleep, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch, kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
const DAY = 86_400_000
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('a bridge frame resent long after the relay took it', () => {
  it('a reply resent over the socket 9 days later is acked and not shown or stored again', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    const sent = bridge.reply('general', 'only once please')
    await a.expectFrame('reply', (f) => f.message.text === 'only once please')
    await bridge.close()

    c.set(c.now() + 9 * DAY)
    relay.runtime.hub.sweep()
    const again = await k.bridge().connect()
    again.send(sent) // what flushOutbox does on ready
    await again.expectFrame('ack', (f) => f.ref === sent.id)

    const shown = a.rec.of('reply', 'in').filter((f) => f.message.text === 'only once please').length
    const stored = relay.runtime.store.db.prepare("select count(*) n from core_events where type = 'reply'").get() as {
      n: number
    }
    expect({ shown, stored: stored.n }).toEqual({ shown: 1, stored: 0 })
  })

  const message = (at: number) => ({
    ...mkFrame('reply'),
    message: {
      id: `m_${newUlid()}`,
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: 'deploy finished',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(at).toISOString(),
    },
  })

  for (const [name, make] of [
    ['reply', message],
    [
      'card.create',
      (at: number) => mkFrame('card.create', { card: buildCard({ thread_id: 'general' }, new Date(at)) }),
    ],
  ] as const) {
    it(`a ${name} posted again 40 days later keeps its first seq and sends no second push`, async () => {
      const c = fakeClock(new Date().toISOString())
      relay = await startTestRelay({ clock: c })
      relay.runtime.store.putSub({ endpoint: 'https://push.example.com/send/x', keys: { p256dh: 'a', auth: 'b' } })
      const frame = make(c.now())
      const post = async () => {
        const res = await bridgeFetch(relay!, 'POST', '/bridge/post', JSON.stringify(frame), {
          'content-type': 'application/json',
        })
        return (await res.json()) as { ack: { seq: number } }
      }
      const first = await post()
      await vi.waitFor(() => expect(relay!.transport.sent.length).toBeGreaterThan(0))

      c.jump(40 * DAY)
      relay.runtime.hub.sweep()
      const pushes = relay.transport.sent.length
      const second = await post()
      await sleep(t(200)) // a second push would be sent after the answer

      expect(second.ack.seq).toBe(first.ack.seq)
      expect(relay.transport.sent.length).toBe(pushes)
    })
  }
})

describe('a card.create the bridge resends while it is unacked (the poll flush, under load)', () => {
  it('stores one card, sends the app one card.create, and acks the resend with the first seq', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge().connect()
    const card = buildCard({ thread_id: 'general' })
    const frame = mkFrame('card.create', { card })
    bridge.send(frame)
    await a.expectFrame('card.create', (f) => f.card.id === card.id)
    bridge.send(frame) // the same frame id again, as flushOutbox does
    await bridge.expectFrame('ack', (f) => f.ref === frame.id)
    await sleep(t(200)) // a second fan-out would arrive after the ack

    const stored = relay.runtime.store.db
      .prepare('select count(*) n from core_cards where card_id = ?')
      .get(card.id) as { n: number }
    const events = relay.runtime.store.db
      .prepare("select count(*) n from core_events where type = 'card.create'")
      .get() as {
      n: number
    }
    const toApp = a.rec.of('card.create', 'in').filter((f) => f.card.id === card.id).length
    expect({ stored: stored.n, events: events.n, toApp }).toEqual({ stored: 1, events: 1, toApp: 1 })
  })
})
