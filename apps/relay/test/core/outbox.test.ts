// Durable outbox to the bridge, supersede and session-stopped alarms, push rules, derived queued status (fake clock).
import { newId, newUlid, runText, signChallenge } from '@talos-app/protocol'
import { type FakeBridge, fakeClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, advanceHeard, kit, newConn, silentBridge, sub } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // the waits of one test add up past 20 s at the default budgets

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const clock = () => fakeClock(new Date().toISOString())

// Waits are on observable state, never a bare sleep before a positive assertion: under load (many agents, load avg 15+)
// a frame or a push can take far longer than 60 ms, and the fake clock only moves when a test advances it.
const WAIT_MS = 10_000
const pushes = (n: number) => waitFor(() => (relay as TestRelay).transport.sent.length >= n, WAIT_MS, `${n} push(es)`)
/** The relay saw the bridge go away (so a fake-clock step that follows arms or fires its offline timers). */
const bridgeGone = () => waitFor(() => !(relay as TestRelay).runtime.hub.bridgeOnline(), WAIT_MS, 'bridge offline')
/** Ping/pong barrier: the relay handles bridge frames in order, so after the pong every earlier frame was handled. */
async function syncBridge(b: FakeBridge) {
  const nonce = `sync_${Math.random().toString(36).slice(2, 12)}`
  b.send({ type: 'ping', nonce })
  await b.expectFrame('pong', (f) => f.nonce === nonce, { timeoutMs: WAIT_MS })
}

describe('durable outbox', () => {
  it('resends an unacked frame after 5 s, 30 s and 2 min, and stops once the bridge has it', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const sent = await a.sendMessage('general', 'are you there')
    // Every wait below is on the bridge socket itself (`reaches` / `sync`), never a fixed sleep: under load a frame can
    // take far longer than 60 ms to cross app -> relay -> bridge, and the fake clock only moves when we advance it.
    await b.reaches('message', sent.id, 1)
    expect(b.count('message', sent.id)).toBe(1)
    c.advance(5_000)
    await b.reaches('message', sent.id, 2)
    expect(b.count('message', sent.id)).toBe(2)
    c.advance(29_000)
    await b.sync()
    expect(b.count('message', sent.id)).toBe(2)
    c.advance(1_000)
    await b.reaches('message', sent.id, 3)
    expect(b.count('message', sent.id)).toBe(3)
    await advanceHeard(c, 120_000, [relay])
    await b.reaches('message', sent.id, 4)
    expect(b.count('message', sent.id)).toBe(4)
    b.ack(sent.id, 'delivered') // it has the frame: no more timed resends, but it stays buffered until consumed
    await b.sync() // the relay has handled the ack before the clock moves
    await advanceHeard(c, 300_000, [relay])
    await b.sync()
    expect(b.count('message', sent.id)).toBe(4)
    await b.close()
    const again = await silentBridge(relay, relay.bridgeKey)
    await again.reaches('message', sent.id, 1)
    expect(again.count('message', sent.id)).toBe(1) // delivered-but-unconsumed comes back on hello
    again.ack(sent.id, 'consumed')
    await again.sync()
    await again.close()
    const last = await silentBridge(relay, relay.bridgeKey)
    await last.sync()
    expect(last.count('message', sent.id)).toBe(0)
  })

  it('marks a hook.event that waited over 15 minutes as backlog', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    const event = {
      id: newId('e'),
      source: 'generic',
      connection: newConn(),
      kind: 'generic.event',
      title: 'Deploy finished',
      summary: 'A deploy finished',
      actor: {},
      ts: new Date(c.now()).toISOString(),
      thread: 'inbox',
      work: false,
      priority: 'normal',
      dedup_key: 'generic:1',
    }
    const live = await relay.relay.services.bus.toBridge(
      { type: 'hook.event', event, delivery: 'live' },
      { durable: true },
    )
    expect(live.queued).toBe(true)
    c.jump(20 * 60_000)
    const b = await silentBridge(relay, relay.bridgeKey)
    await b.reaches('hook.event', undefined, 1)
    const got = b.received.find((f) => f.type === 'hook.event')
    expect(got?.delivery).toBe('backlog')
  })

  it('a frame past its ttl is not resent', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    await relay.relay.services.bus.toBridge(
      { type: 'device.revoked', device_id: 'd_aaaaaaaaaaaaaaaaaaaa' },
      { durable: true, ttl_s: 60 },
    )
    c.jump(120_000)
    const b = await silentBridge(relay, relay.bridgeKey)
    await b.sync()
    expect(b.count('device.revoked')).toBe(0)
  })
})

describe('alarms', () => {
  /** A bridge socket from `ip` that signs in, driven through the hub so the address can be chosen. */
  async function bridgeFrom(r: TestRelay, c: ReturnType<typeof clock>, ip: string, standby = false) {
    const sent: Array<Record<string, unknown>> = []
    const closes: number[] = []
    const conn = {
      send: (text: string) => void sent.push(JSON.parse(text)),
      close: (code: number) => void closes.push(code),
      terminate: () => void closes.push(-1),
    }
    const sock = r.runtime.hub.attachBridge(conn, { ip, relayHost: 'relay.example.com' })
    sock.onMessage(
      JSON.stringify({
        v: 1,
        type: 'hello',
        id: newUlid(),
        ts: new Date(c.now()).toISOString(),
        role: 'bridge',
        key_id: r.bridgeKey.keyId,
        sig: await signChallenge(r.bridgeKey.privateKey, sent[0] as never),
        client: { name: 'bridge', version: '1', ...(standby ? { features: [] } : {}) },
        agent_config_rev: 0,
        ...(standby ? { standby: true } : {}),
      }),
    )
    // a standby is turned away while another bridge holds the slot, and signs in when it finds the slot empty
    if (standby)
      await waitFor(
        () => closes.includes(4409) || sent.some((f) => f.type === 'ready'),
        WAIT_MS,
        `the standby from ${ip} answered`,
      )
    else await waitFor(() => sent.some((f) => f.type === 'ready'), WAIT_MS, `the bridge from ${ip} signed in`)
    return { closes, sock }
  }
  /** The owner's bridge sends its config, as a real one does after it signs in. */
  async function syncConfig(
    r: TestRelay,
    c: ReturnType<typeof clock>,
    sock: { onMessage: (t: string) => void },
    patch: Partial<typeof DEFAULT_AGENT_CONFIG>,
  ) {
    sock.onMessage(
      JSON.stringify({
        v: 1,
        type: 'config.sync',
        id: newUlid(),
        ts: new Date(c.now()).toISOString(),
        config: { ...DEFAULT_AGENT_CONFIG, ...patch, rev: 2 },
        rev: 2,
      }),
    )
    await waitFor(() => r.runtime.hub.agentConfig()?.rev === 2, WAIT_MS, 'the config synced')
  }
  const takeovers = (r: TestRelay) =>
    r.transport.sent.filter((s) => s.payload.notification.body.startsWith('Another Mac took over your Talos bridge'))

  it(
    'a replaced bridge that is still alive on another address pushes the owner at once, with the time in their zone',
    async () => {
      const c = fakeClock('2026-11-10T21:07:30.000Z')
      relay = await startTestRelay({ clock: c })
      relay.runtime.store.putSub(sub())
      const mine = await bridgeFrom(relay, c, '198.51.100.5')
      await syncConfig(relay, c, mine.sock, { timezone: 'Asia/Tokyo' })
      await bridgeFrom(relay, c, '203.0.113.9')
      expect(mine.closes).toContain(4409)
      await sleep(50)
      expect(takeovers(relay)).toHaveLength(0) // a replace alone proves nothing
      c.advance(60_000) // the time is the replace's, not the standby's
      await bridgeFrom(relay, c, '198.51.100.5', true) // the owner's Mac, still running, asks to come back
      await waitFor(() => takeovers(relay as TestRelay).length === 1, WAIT_MS, 'the takeover push')
      expect(takeovers(relay)[0]?.payload.notification.body).toBe('Another Mac took over your Talos bridge at 06:07')
    },
    t(60_000),
  )

  it('a bridge that takes the slot and leaves before the owner asks back is still reported', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    await bridgeFrom(relay, c, '198.51.100.5')
    const thief = await bridgeFrom(relay, c, '203.0.113.9') // takes ready and the backlog
    thief.sock.onClose()
    await bridgeFrom(relay, c, '198.51.100.5', true) // finds the slot empty and signs in again
    await waitFor(() => takeovers(relay as TestRelay).length === 1, WAIT_MS, 'the takeover push')
  })

  it('a standby long after the last replace is not a takeover', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    await bridgeFrom(relay, c, '198.51.100.5')
    const other = await bridgeFrom(relay, c, '203.0.113.9')
    other.sock.onClose()
    c.advance(11 * 60_000)
    await bridgeFrom(relay, c, '198.51.100.5', true)
    await sleep(50)
    expect(takeovers(relay)).toHaveLength(0)
  })

  it('a standby from the same address is not a takeover', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    await bridgeFrom(relay, c, '198.51.100.5')
    await bridgeFrom(relay, c, '198.51.100.5')
    await bridgeFrom(relay, c, '198.51.100.5', true)
    await sleep(50)
    expect(takeovers(relay)).toHaveLength(0)
  })

  it('a time zone that cannot be read gives no time', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    await bridgeFrom(relay, c, '198.51.100.5')
    const hub = relay.runtime.hub as unknown as { agentConfig: () => unknown }
    const real = hub.agentConfig.bind(hub)
    hub.agentConfig = () => ({ ...(real() as object), ...DEFAULT_AGENT_CONFIG, timezone: 'Not/AZone' })
    await bridgeFrom(relay, c, '203.0.113.9')
    await bridgeFrom(relay, c, '198.51.100.5', true)
    await waitFor(() => takeovers(relay as TestRelay).length === 1, WAIT_MS, 'the takeover push')
    expect(takeovers(relay)[0]?.payload.notification.body).toBe('Another Mac took over your Talos bridge')
  })

  it(
    'takeover pushes come at most once in 10 minutes',
    async () => {
      const c = clock()
      relay = await startTestRelay({ clock: c })
      relay.runtime.store.putSub(sub())
      await bridgeFrom(relay, c, '198.51.100.5')
      await bridgeFrom(relay, c, '203.0.113.9')
      await bridgeFrom(relay, c, '198.51.100.5', true)
      await waitFor(() => takeovers(relay as TestRelay).length === 1, WAIT_MS, 'the first takeover push')
      // the same takeover asks again every minute: told once
      c.advance(60_000)
      await bridgeFrom(relay, c, '198.51.100.5', true)
      // a second takeover 5 minutes in: still within the 10
      c.advance(4 * 60_000)
      await bridgeFrom(relay, c, '203.0.113.9')
      await bridgeFrom(relay, c, '198.51.100.5', true)
      await sleep(50)
      expect(takeovers(relay)).toHaveLength(1)
      // another one after 10 minutes is told
      c.advance(6 * 60_000)
      await bridgeFrom(relay, c, '203.0.113.9')
      await bridgeFrom(relay, c, '198.51.100.5', true)
      await waitFor(() => takeovers(relay as TestRelay).length === 2, WAIT_MS, 'the takeover push after 10 minutes')
    },
    t(90_000),
  )

  it('a takeover push is heard even with notifications switched off', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    const owner = await bridgeFrom(relay, c, '198.51.100.5')
    await syncConfig(relay, c, owner.sock, {
      notifications: { master: false, show_thread_names: 'fixed_only', web_message_text: true },
    })
    expect(relay.runtime.hub.agentConfig()?.notifications.master).toBe(false)
    await bridgeFrom(relay, c, '203.0.113.9')
    await bridgeFrom(relay, c, '198.51.100.5', true)
    await waitFor(() => takeovers(relay as TestRelay).length === 1, WAIT_MS, 'the takeover push')
  })

  it(
    'supersedes three times in an hour raise one push intent',
    async () => {
      const c = clock()
      relay = await startTestRelay({ clock: c })
      relay.runtime.store.putSub(sub())
      const k = kit(relay)
      const bridges = []
      for (let i = 0; i < 5; i++) {
        bridges.push(await k.bridge().connect())
        await sleep(30)
      }
      const keyAlarms = () =>
        (relay as TestRelay).transport.sent.filter(
          (s) => s.payload.notification.body === 'Your bridge key may be in use somewhere else',
        )
      await waitFor(() => keyAlarms().length >= 1, WAIT_MS, 'key alarm')
      await sleep(50) // room for a wrong second alarm to show up
      expect(keyAlarms()).toHaveLength(1)
    },
    t(60_000),
  )

  it('a bridge that reconnects within 5 minutes raises nothing', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    const k = kit(relay)
    const b1 = await k.bridge().connect()
    await b1.close()
    await bridgeGone()
    c.jump(2 * 60_000)
    await k.bridge().connect()
    await advanceHeard(c, 10 * 60_000, [relay])
    expect(relay.transport.sent).toHaveLength(0)
  })
})

describe('push rules', () => {
  async function setup(configPatch: Record<string, unknown> = {}) {
    const c = clock()
    c.set(Date.parse('2026-10-28T15:00:00Z'))
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    const k = kit(relay)
    const app = await k.connectedApp({ visible: false })
    const bridge = await k.bridge().connect()
    if (Object.keys(configPatch).length) {
      const base = app.rec.of('ready', 'in')[0]?.agent_config as Record<string, unknown>
      bridge.send({ type: 'config.sync', config: { ...base, rev: 1, ...configPatch }, rev: 1 })
      await app.expectFrame('config.sync')
    }
    return { c, k, app, bridge }
  }
  const bodies = () => (relay as TestRelay).transport.sent.map((s) => s.payload.notification.body)

  it('a secret in a reply never reaches the push (a password line, through the real hub)', async () => {
    const { app, bridge } = await setup()
    bridge.reply('general', 'the launch code: password=hunter2 ok')
    await app.expectFrame('reply')
    await pushes(1)
    expect(JSON.stringify((relay as TestRelay).transport.sent)).not.toContain('hunter2')
  })

  describe('the relay still tracks who is at a screen (scheduler alerts use it), and no reply push depends on it', () => {
    const isPresent = () => (relay as TestRelay).runtime.hub.anyVisible()
    async function visibleSetup() {
      const c = clock()
      c.set(Date.parse('2026-10-28T15:00:00Z'))
      relay = await startTestRelay({ clock: c })
      relay.runtime.store.putSub(sub())
      const k = kit(relay)
      const app = await k.connectedApp({ visible: true })
      const bridge = await k.bridge().connect()
      return { c, app, bridge }
    }

    it('a visible screen nobody touches stops counting as present after 60 s; the phone gets the push before and after', async () => {
      const { c, app, bridge } = await visibleSetup()
      expect(isPresent()).toBe(true)
      bridge.reply('general', 'one')
      await app.expectFrame('reply', (f) => f.message.text === 'one')
      await pushes(1) // someone is there, and the phone is told anyway
      await advance(c, 61_000, 20_000)
      expect(isPresent()).toBe(false)
      bridge.reply('general', 'two')
      await app.expectFrame('reply', (f) => f.message.text === 'two')
      await pushes(2)
      expect(bodies()).toEqual(['one', 'two'])
    })

    it('activity keeps a visible screen present until it hides', async () => {
      const { c, app, bridge } = await visibleSetup()
      for (let i = 0; i < 3; i++) {
        await advance(c, 40_000, 20_000)
        app.send({ type: 'visibility', state: 'visible' })
        const nonce = newUlid()
        app.send({ type: 'ping', nonce })
        await app.expectFrame('pong', (f) => f.nonce === nonce)
        expect(isPresent()).toBe(true)
      }
      bridge.reply('general', 'still here')
      await app.expectFrame('reply', (f) => f.message.text === 'still here')
      await pushes(1)
      expect(bodies()).toEqual(['still here'])
      app.send({ type: 'visibility', state: 'hidden' })
      await waitFor(() => !isPresent(), WAIT_MS, 'hidden')
    })

    it('a message the owner just sent counts as being there, with a client that sends no activity frames', async () => {
      const { c, app, bridge } = await visibleSetup()
      await advance(c, 70_000, 20_000)
      expect(isPresent()).toBe(false)
      await app.sendMessage('general', 'back at it')
      app.send({ type: 'ping', nonce: 'barrier3' }) // frames are handled in order: after the pong the message was stamped
      await app.expectFrame('pong', (f) => f.nonce === 'barrier3')
      expect(isPresent()).toBe(true)
      await advance(c, 30_000, 10_000)
      bridge.reply('general', 'thirty seconds later')
      await app.expectFrame('reply', (f) => f.message.text === 'thirty seconds later')
      await pushes(1)
      expect(bodies()).toEqual(['thirty seconds later'])
    })
  })
})

describe('derived queued status', () => {
  it('keeps an accepted pane Run out of queued without another owner message', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    const app = await kit(relay).connectedApp()
    const bridge = await silentBridge(relay, relay.bridgeKey)
    const text = runText('echo hello\n', 'sh')
    if (!text) throw new Error('Expected a valid Run script')
    const run = await app.sendMessage('general', text, {
      intent: 'run',
      run_where: 'pane',
      run_block: { message_id: newId('m'), index: 0 },
    })
    await bridge.reaches('message', run.id, 1)
    bridge.send({ type: 'receipt', message_id: run.client_msg_id, state: 'seen' })
    bridge.ack(run.id, 'consumed')
    await bridge.sync()
    await advance(c, 31_000)
    expect(relay.runtime.store.getMeta(run.client_msg_id).receipt).toBe('seen')
    expect(relay.runtime.store.getStatus('general')?.state).not.toBe('queued')
    await bridge.close()
  })

  it('emits queued when a delivered message is not seen within 30 s, and not when it is', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
    const quiet = await app.sendMessage('general', 'fast one')
    await bridge.expectFrame('ack', (f) => f.ref === quiet.id && f.stage === 'consumed', { direction: 'out' })
    await syncBridge(bridge) // the relay has handled the ack (and armed the queued timer) before anything else
    bridge.send({ type: 'receipt', message_id: quiet.client_msg_id, state: 'seen' })
    await app.expectFrame('receipt', (f) => f.state === 'seen')
    await advance(c, 31_000, 5_000)
    await sleep(40)
    expect(app.rec.of('status', 'in')).toHaveLength(0)

    const slow = await app.sendMessage('general', 'slow one')
    await bridge.expectFrame('ack', (f) => f.ref === slow.id && f.stage === 'consumed', { direction: 'out' })
    await syncBridge(bridge)
    await advance(c, 31_000, 5_000)
    const status = await app.expectFrame('status', (f) => f.state === 'queued')
    expect(status.thread_id).toBe('general')
    expect(status.label).toBe('Busy with another task')
    // a reply clears it by way of the bridge's own status
    bridge.send({ type: 'status', thread_id: 'general', state: 'working', since: new Date().toISOString() })
    await app.expectFrame('status', (f) => f.state === 'working')
    const late = await k.connectedApp()
    expect(late.rec.of('ready', 'in')[0]?.statuses?.find((s) => s.thread_id === 'general')?.state).toBe('working')
  })
})
