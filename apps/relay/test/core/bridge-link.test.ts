// The Mac's link to the relay: who may hold it, what waits, what is sent once.

import { randomBytes } from 'node:crypto'
import { BRIDGE_STANDBY_FEATURE, CATCHUP_SNAPSHOT_FEATURE, generateBridgeKey, newUlid } from '@talos-app/protocol'
import { FakeBridge, fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { handled, kit, silentBridge } from './helpers.ts'

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('two bridges', () => {
  vi.setConfig({ testTimeout: t(40_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  const standbyBridge = (rr: RealRelay) => new FakeBridge({ relayWs: rr.wsBase, key: rr.bridgeKey, standby: true })

  describe('two bridges with one key', () => {
    it('tells a bridge it may stand by, and a standby hello never replaces the bridge that is connected', async () => {
      r = await startRealRelay()
      const holder = await r.bridge().connect()
      expect(
        holder.rec.frames.some((f) => f.frame.type === 'ready' && f.frame.features?.includes(BRIDGE_STANDBY_FEATURE)),
      ).toBe(true)
      expect(await standbyBridge(r).connectExpectingRefusal()).toBe(4409)
      expect(holder.connected).toBe(true)
      expect(holder.closeCode).toBeNull()
      expect(r.runtime.hub.bridgeOnline()).toBe(true)
    })

    it('a standby hello that is not signed with the key is refused as any other hello is', async () => {
      r = await startRealRelay()
      await r.bridge().connect()
      const stranger = new FakeBridge({ relayWs: r.wsBase, key: await generateBridgeKey(), standby: true })
      expect(await stranger.connectExpectingRefusal()).toBe(4401)
      expect(r.runtime.hub.presence().superseded).toBeUndefined()
    })
  })
})

describe('data key mismatch', () => {
  // A valid key for a different volume must fail at boot, even if no config has been saved.
  const otherKey = () => randomBytes(32).toString('base64')
  let open: TestRelay | null = null
  afterEach(async () => {
    await open?.stop()
    open = null
  })

  async function bootError(dir: string): Promise<string | null> {
    try {
      open = await startTestRelay({ dir, env: { DATA_KEY: otherKey() } })
      return null
    } catch (e) {
      return (e as Error).message
    }
  }

  describe('restart with a different DATA_KEY', () => {
    it('refuses to boot when only buffered events are stored', async () => {
      const a = await startTestRelay()
      a.runtime.store.appendEvent({
        frame: { v: 1, type: 'presence', id: newUlid(), ts: new Date().toISOString() },
        audience: 'app',
        threadId: 'general',
      })
      await a.stopKeepData()
      const err = await bootError(a.dir)
      expect(err, 'relay booted with a DATA_KEY that cannot read its own volume').toMatch(/DATA_KEY/)
    })
  })
})

it('a reply resent over the socket 9 days later is acked and not shown or stored again', async () => {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c })
  const k = kit(relay)
  const a = await k.connectedApp()
  const bridge = await k.bridge().connect()
  const sent = bridge.reply('general', 'only once please')
  await a.expectFrame('reply', (f) => f.message.text === 'only once please')
  await bridge.close()

  c.set(c.now() + 9 * 86_400_000)
  relay.runtime.hub.sweep()
  const again = await k.bridge().connect()
  again.send(sent) // what flushOutbox does on ready
  await again.expectFrame('ack', (f) => f.ref === sent.id)
  await handled(a)
  expect(a.rec.of('reply', 'in')).toHaveLength(1)
  expect(relay.runtime.store.db.prepare("select 1 from core_events where type = 'reply'").get()).toBeUndefined()
})

describe('offline queue', () => {
  // A new connection replays every unconsumed message in order, including after a restart.
  vi.setConfig({ testTimeout: t(30_000) })

  const ids = (b: { received: Array<Record<string, unknown>> }) =>
    b.received.filter((f) => f.type === 'message').map((f) => String(f.id))

  async function world() {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const app = await kit(relay).connectedApp({ visible: false })
    const send = async (n: number, from = 1) => {
      const out: string[] = []
      for (let i = from; i < from + n; i++) {
        const m = await app.sendMessage('general', `queued ${i}`)
        await app.expectFrame('ack', (f) => f.ref === m.id)
        out.push(m.id)
      }
      return out
    }
    return { c, r: relay, app, send }
  }

  describe('owner messages while no bridge is connected', () => {
    it('after the bridge process restarts: only what it never consumed comes back, with what arrived meanwhile, in order', async () => {
      const { r, send } = await world()
      const first = await send(5)
      const b1 = await silentBridge(r, r.bridgeKey)
      await b1.sync()
      expect(ids(b1)).toEqual(first)
      b1.ack(first[0] as string, 'consumed') // the agent took two before the process died
      b1.ack(first[1] as string, 'consumed')
      b1.ack(first[2] as string, 'delivered') // this one reached the process but was never pushed into the agent
      await b1.sync()
      b1.ws.terminate() // the process dies: no close handshake
      await waitFor(() => !r.runtime.hub.bridgeOnline(), 10_000, 'the relay to see the bridge go')
      const meanwhile = await send(2, 6)

      const b2 = await silentBridge(r, r.bridgeKey)
      await b2.sync()
      expect(ids(b2)).toEqual([...first.slice(2), ...meanwhile]) // 3, 4, 5, then 6, 7: none lost, none repeated, in order
      for (const id of ids(b2)) b2.ack(id, 'consumed')
      await b2.sync()
      await b2.close()
      const b3 = await silentBridge(r, r.bridgeKey)
      await b3.sync()
      expect(ids(b3)).toEqual([]) // everything was consumed: a third hello replays nothing
    })
  })
})

describe('catchup snapshot', () => {
  // A device that was away for days gets the newest state in one frame, not every missed one (src/core/catchup-snapshot.ts).
  vi.setConfig({ testTimeout: t(30_000) })

  describe('back after a long absence', () => {
    let relay: TestRelay
    let bridge: FakeBridge
    beforeEach(async () => {
      relay = await startTestRelay()
      bridge = await kit(relay).bridge({ verifyOwner: false, autoReply: false }).connect()
    })
    afterEach(async () => {
      await relay.stop()
    })
    const stored = () => relay.runtime.store.maxSeq()
    const settle = async () => {
      const nonce = `n${Math.random().toString(36).slice(2, 10)}`
      bridge.send({ type: 'ping', nonce })
      await bridge.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in', timeoutMs: 15_000 })
    }
    const back = async (lastSeq: number, features = [CATCHUP_SNAPSHOT_FEATURE]) => {
      const app = kit(relay).app({ lastSeq, features })
      await app.connect()
      return app
    }

    const card = (title: string, thread_id = 'general', extra: Record<string, unknown> = {}) =>
      bridge.createCard({ thread_id, title, ...extra })
    const end = (c: { id: string }, reason?: string) =>
      bridge.send({ type: 'card.update', card_id: c.id, state: 'expired', ...(reason ? { reason } : {}) })
    /** Every frame the same device would have been paged, for what the snapshot must agree with. */
    const paged = async (since: number) => {
      const app = await back(since, [])
      for (let page = await app.expectFrame('catchup.batch'); page.more; ) {
        const from = page.to_seq
        app.send({ type: 'catchup.request', since_seq: from })
        page = await app.expectFrame('catchup.batch', (f) => f.from_seq === from + 1)
      }
      return app.rec.of('catchup.batch', 'in').flatMap((b) => b.frames) as Array<Record<string, unknown>>
    }

    it('gets one snapshot that agrees with a full replay for everything the device held', async () => {
      let seed = 7
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648
        return Math.floor((seed / 2147483648) * n)
      }
      const threads = ['general', 'trips', 'calm']
      const at = () => threads[rnd(3)] as string
      const cards = Array.from({ length: 30 }, (_, i) => card(`Held ${i}`, at()))
      const views = Array.from({ length: 12 }, () => `av_${newUlid()}`)
      await settle()
      const since = stored()
      for (let i = 0; i < 700; i++) {
        const c = cards[rnd(cards.length)] as { id: string }
        const pick = rnd(6)
        if (pick === 0) cards.push(card(`New ${i}`, at()))
        else if (pick === 1) end(c, [undefined, 'expired', 'withdrawn'][rnd(3)])
        else if (pick === 2)
          bridge.send({
            type: 'app.update',
            view_id: views[rnd(views.length)],
            thread_id: 'general',
            state: ['superseded', 'closed', 'revoked'][rnd(3)],
          })
        else bridge.reply(at(), `line ${i}`)
      }
      await settle()
      const replay = await paged(since)
      const snap = await (await back(since)).expectFrame('catchup.snapshot')
      const states = new Map<unknown, unknown>()
      const viewStates = new Map<unknown, unknown>()
      for (const f of replay) {
        if (f.type === 'card.update') states.set(f.card_id, f.state)
        if (f.type === 'app.update') viewStates.set(f.view_id, f.state)
      }
      for (const c of cards.slice(0, 30)) {
        const now = snap.cards.find((x) => x.id === c.id)?.state
        expect([c.id, now ?? (snap.pending.includes(c.id as never) ? undefined : 'missing')]).toEqual([
          c.id,
          states.get(c.id),
        ])
      }
      expect(snap.to_seq).toBe(stored())
      expect([...snap.threads].sort()).toEqual([...threads].sort()) // the loop below is about all of them
      expect(new Map(snap.app_states.map((v) => [v.view_id, v.state]))).toEqual(viewStates)
      for (const thread of snap.threads) {
        const rows = snap.messages.filter((m) => m.thread_id === thread && m.text?.startsWith('line'))
        const said = replay.flatMap((f) =>
          f.type === 'reply' ? [f.message as { thread_id: string; text: string }] : [],
        )
        expect(rows.map((m) => m.text)).toEqual(
          said
            .filter((m) => m.thread_id === thread)
            .slice(-rows.length)
            .map((m) => m.text),
        )
      }
    })
  })
})

describe('log privacy', () => {
  it('never contain message text, card text, push subscription secrets, bridge key ids or signatures', async () => {
    const lines: string[] = []
    const rec = (level: string) => (obj: object | string, msg?: string) =>
      void lines.push(`${level} ${JSON.stringify(obj)} ${msg ?? ''}`)
    const log: Logger = {
      debug: rec('debug'),
      info: rec('info'),
      warn: rec('warn'),
      error: rec('error'),
      child: () => log,
    }
    relay = await startTestRelay({ log, env: { LOG_LEVEL: 'debug' } })
    relay.runtime.store.putSub({
      endpoint: 'https://push.example.com/send/ENDPOINTMARK',
      keys: { p256dh: 'P256MARK', auth: 'AUTHMARK' },
    })
    const k = kit(relay)
    const app = await k.connectedApp({ visible: false })
    const bridge = await k.bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk } }).connect()
    const sent = await app.sendMessage('general', 'LOGMARK-private-words')
    await app.expectFrame('reply', (f) => f.message.text?.includes('LOGMARK') === true)
    bridge.createCard({ thread_id: 'general', title: 'LOGMARK-card' })
    await app.expectFrame('card.create')
    // The pushes for the reply and the card have gone out (the sender is asked once per push) and their log lines are in.
    await waitFor(() => (relay?.transport.sent.length ?? 0) >= 2, 3000, 'a push for the reply and one for the card')
    await waitFor(() => lines.some((l) => l.includes('push')), 3000, 'a log line about the push')
    const all = lines.join('\n')
    expect(all).not.toContain('LOGMARK')
    for (const secret of ['ENDPOINTMARK', 'P256MARK', 'AUTHMARK']) expect(all).not.toContain(secret)
    expect(all).toContain('push') // a push was tried, so the lines above had the chance to leak the subscription
    expect(all).not.toContain(sent.osig)
    expect(all).not.toContain(relay.bridgeKey.keyId)
  })
})
