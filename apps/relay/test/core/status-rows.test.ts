// What a device is told about a thread: working, needs you, read, answered.

import { bindingFrom, type HealthBeatT, newId, type PermissionExplainT, payloadHash } from '@talos-app/protocol'
import { type FakeApp, type FakeBridge, fakeClock, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { buildHome } from '../../../web/src/features/home/groups.ts'
import { createSocketClient, type SocketClient } from '../../../web/src/lib/socketClient.ts'
import { createMemoryStorage } from '../../../web/src/lib/storage.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit, silentBridge } from './helpers.ts'

describe('status truth', () => {
  // D17: thread status must not lie. Derived queued clears on a reply; working resets when the bridge drops or a new one authes.
  vi.setConfig({ testTimeout: t(60_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })
  const stateOf = (id: string) => (relay as TestRelay).runtime.store.getStatus(id)?.state

  describe('status truth (D17)', () => {
    it('working resets to idle when the bridge drops, and the app is told', async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const app = await k.connectedApp()
      const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
      bridge.send({ type: 'status', thread_id: 'general', state: 'working', since: new Date().toISOString() })
      await app.expectFrame('status', (f) => f.state === 'working')
      await bridge.close()
      await app.expectFrame('status', (f) => f.state === 'idle' && f.thread_id === 'general')
      expect(stateOf('general')).toBe('idle')
    })

    it("Main's turn ending clears the working row on every device", async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const app = await k.connectedApp()
      const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
      const state = (busy: boolean) => ({
        session_id: 'sess_main',
        source: 'mod',
        capabilities: ['stop'],
        busy,
        ...(busy ? { turn_id: 'turn_1' } : {}),
        rate_limits: [],
        surfaces: [],
        at: new Date().toISOString(),
      })
      bridge.send({ type: 'session.state', state: state(true) })
      bridge.send({ type: 'status', thread_id: 'general', state: 'working', since: new Date().toISOString() })
      await app.expectFrame('status', (f) => f.state === 'working')
      bridge.send({ type: 'session.state', state: state(false) })
      await app.expectFrame('status', (f) => f.state === 'idle' && f.thread_id === 'general')
    })
  })
})

describe('main presence', () => {
  // Main's state (the supervisor's run/main-state, reduced to one word by the bridge) reaches the app through presence: the
  // beat that carries it is kept, a change goes out to the apps at once, a beat without it clears it, and it is shown only
  // while the bridge is online. The real relay (real auth, real hub, real sockets).
  vi.setConfig({ testTimeout: t(60_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  const beat = (main?: string): HealthBeatT =>
    ({
      bridge: { version: 'test', started_at: new Date().toISOString() },
      ...(main ? { main } : {}),
      mod: { state: 'absent', last_seen: null, expected: false },
      tts: false,
      sqlite: { fts5: true },
    }) as HealthBeatT

  describe('presence.main', () => {
    it('signin goes out at once, a change goes out, a beat without it clears it, and an offline bridge shows none', async () => {
      r = await startRealRelay()
      const app = r.app(await r.owner())
      await app.connect()
      const b = await r.bridge().connect()
      // each step waits for a presence frame sent after it, and checks what the hub says now
      const step = async (
        main: string | undefined,
        pred: (f: { main?: string; bridge_online: boolean }) => boolean,
      ) => {
        const since = app.rec.frames.length
        b.send({ type: 'health.beat', beat: beat(main) })
        await app.expectFrame('presence', pred, { since })
        expect(r?.runtime.hub.presence().main).toBe(main)
      }
      await step('signin', (f) => f.main === 'signin')
      await step('running', (f) => f.main === 'running')
      await step(undefined, (f) => f.bridge_online === true && f.main === undefined)
      await step('signin', (f) => f.main === 'signin')
      // an unchanged beat sends no presence
      const before = app.rec.of('presence').length
      b.send({ type: 'health.beat', beat: { ...beat('signin'), tts: true } })
      await waitFor(
        () => r?.runtime.store.getState('health_beat')?.includes('"tts":true') === true,
        3000,
        'the beat stored',
      )
      await new Promise((res) => setTimeout(res, t(200)))
      expect(app.rec.of('presence').length).toBe(before)
      const since = app.rec.frames.length
      await b.close()
      await app.expectFrame('presence', (f) => f.bridge_online === false && f.main === undefined, { since })
      await app.close()
    })
  })
})

describe('needs you cleared', () => {
  // A `needs_you` the agent set with `set_status` ends when the owner answers: a message the relay accepts in that thread, or
  // Mark done on its Home row (`thread.done`). Real relay, the real app client on two devices, and Home's own grouping.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  const clients: SocketClient[] = []
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close()
    await relay?.stop()
    relay = null
  })

  const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()
  const needsYou = (since = iso(), thread_id = 'general') => ({
    type: 'status',
    thread_id,
    state: 'needs_you',
    label: 'Which hotel?',
    since,
  })
  const rowOf = (id = 'general') => (relay as TestRelay).runtime.store.getStatus(id)

  async function start() {
    relay = await startTestRelay()
    const r = relay
    const bridge = await kit(r).bridge({ verifyOwner: false, autoReply: false }).connect()
    return { r, bridge }
  }

  /** One of the owner's devices: the app's real socket client, signed in with the test session headers. */
  async function device(r: TestRelay): Promise<SocketClient> {
    class Signed extends WebSocket {
      constructor(url: string | URL) {
        super(url, { headers: r.appHeaders })
      }
    }
    const c = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${r.wsBase}/ws`,
      WebSocketImpl: Signed as unknown as typeof globalThis.WebSocket,
      isOnline: () => true,
      backoff: { baseMs: 20, maxMs: 40 },
    })
    clients.push(c)
    await c.ensureDevice()
    await c.start({ pinned: true })
    await waitFor(() => c.store.getState().connection === 'online', 8000, 'online')
    return c
  }
  /** What Home shows on that device: the ids under Needs you, and the number on the tab. */
  function home(c: SocketClient) {
    const m = buildHome(c.store.getState(), { nowMs: Date.now(), timeZone: 'UTC', localSnoozed: new Map() })
    return { rows: m.groups.find((g) => g.id === 'needs_you')?.rows.map((r) => r.id), count: m.needsYouCount }
  }
  const LISTED = { rows: ['general'], count: 1 }
  const NOTHING = { rows: [], count: 0 }
  const both = async (cs: SocketClient[], want: typeof LISTED | typeof NOTHING, what: string) => {
    await waitFor(() => cs.every((c) => home(c).count === want.count), 8000, what)
    for (const c of cs) expect(home(c)).toEqual(want)
  }

  describe('Home on two devices', () => {
    it('the owner replies on one: the row and the number go on both, and on a device that connects later', async () => {
      const { r, bridge } = await start()
      const phone = await device(r)
      const mac = await device(r)
      bridge.send(needsYou())
      await both([phone, mac], LISTED, 'listed on both')
      await phone.sendMessage({ threadId: 'general', text: 'the first one' })
      await both([phone, mac], NOTHING, 'gone on both')
      expect(home(await device(r))).toEqual(NOTHING)
    })
  })

  it('a thread put to sleep sleeps on every device, also one that connects later, until a message comes', async () => {
    const { r } = await start()
    const [phone, mac] = [await device(r), await device(r)]
    const slept = (c: SocketClient) => Object.keys(c.store.getState().threadUse?.asleep ?? {})
    expect(phone.setThreadsAsleep(['general'], true)).toBe(true)
    await waitFor(() => slept(phone).length + slept(mac).length === 2, 8000, 'asleep on both')
    expect(slept(await device(r))).toEqual(['general'])
    await phone.sendMessage({ threadId: 'general', text: 'good morning' })
    const late = await device(r)
    expect([slept(late), Object.keys(late.store.getState().threadUse?.used ?? {})]).toEqual([[], ['general']])
  })

  describe('what a reply clears', () => {
    it('the same message sent again (its ack was lost) does not clear what the agent asked after it', async () => {
      const { r, bridge } = await start()
      const app = await kit(r).connectedApp()
      const sent = await app.sendMessage('general', 'the first one')
      await app.expectFrame('ack', (f) => f.ref === sent.id)
      bridge.send(needsYou())
      await app.expectFrame('status', (f) => f.state === 'needs_you')
      const mark = app.rec.frames.length
      app.send(sent)
      await app.expectFrame('ack', (f) => f.ref === sent.id, { since: mark })
      expect(rowOf()?.state).toBe('needs_you')
    })

    it('only that thread, and only needs_you: another thread`s mark and a working row stay', async () => {
      const { r, bridge } = await start()
      const app = await kit(r).connectedApp()
      bridge.send(needsYou(iso(), 'inbox'))
      bridge.send({ type: 'status', thread_id: 'general', state: 'working', since: iso() })
      await app.expectFrame('status', (f) => f.state === 'working')
      const sent = await app.sendMessage('general', 'and this too')
      await app.expectFrame('ack', (f) => f.ref === sent.id)
      await sleep(t(80))
      expect(rowOf('general')?.state).toBe('working')
      expect(rowOf('inbox')?.state).toBe('needs_you')
    })
  })
})

describe('mark unread', () => {
  // D36, relay part: `thread.unread` lowers the read mark (the only frame that does; `thread.read` is a max), answers every
  // device including the sender, survives a reconnect, and a thread whose counting rows aged out of the 7-day buffer still
  // reads as one unread (a manual flag) until the next `thread.read`.
  vi.setConfig({ testTimeout: t(20_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  async function world(opts: { clock?: ReturnType<typeof fakeClock> } = {}) {
    relay = await startTestRelay(opts.clock ? { clock: opts.clock } : {})
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await k.connectedApp()
    const bridge = await k.bridge().connect()
    return { k, a, b, bridge, r: relay }
  }
  const readyOf = async (k: ReturnType<typeof kit>) => (await k.connectedApp()).rec.of('ready', 'in')[0]

  describe('D36 mark unread (real relay)', () => {
    it('lowers the read mark to just under the newest counting row and tells every device, the sender too', async () => {
      const { k, a, b, bridge } = await world()
      bridge.reply('general', 'one')
      bridge.reply('general', 'two')
      const second = await a.expectFrame('reply', (f) => f.message.text === 'two')
      const seq2 = second.relay?.seq as number
      a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: seq2 })
      await b.expectFrame('thread.read', (f) => f.up_to_seq === seq2)
      expect((await readyOf(k))?.unread).toEqual({})

      a.send({ type: 'thread.unread', thread_id: 'general' })
      const mine = await a.expectFrame('thread.unread', (f) => f.count !== undefined)
      const theirs = await b.expectFrame('thread.unread', (f) => f.count !== undefined)
      for (const f of [mine, theirs]) expect(f).toMatchObject({ thread_id: 'general', up_to_seq: seq2 - 1, count: 1 })

      // a reconnecting device sees the same: one unread, and the mark the Timeline draws its "new" line from
      const ready = await readyOf(k)
      expect(ready?.unread).toEqual({ general: 1 })
      expect(ready?.read_upto).toEqual({ general: seq2 - 1 })

      // reading it again raises the mark; and a thread.read BELOW the mark still changes nothing (it is a max)
      b.send({ type: 'thread.read', thread_id: 'general', up_to_seq: seq2 })
      await a.expectFrame('thread.read', (f) => f.up_to_seq === seq2)
      expect((await readyOf(k))?.unread).toEqual({})
      a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: 1 })
      await sleep(t(80))
      expect((await readyOf(k))?.read_upto).toEqual({ general: seq2 })
    })

    it('a thread.read reaches the other devices with the count the relay still holds, whatever the sender put there', async () => {
      const { k, a, b, bridge } = await world()
      const seqs: number[] = []
      for (const text of ['one', 'two', 'three']) {
        bridge.reply('general', text)
        seqs.push((await a.expectFrame('reply', (f) => f.message.text === text)).relay?.seq as number)
      }
      bridge.reply('general', 'quiet', { silent: true }) // stored above every mark here, never counted
      await a.expectFrame('reply', (f) => f.message.text === 'quiet')
      const [one, , three] = seqs as [number, number, number]

      a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: one, count: 99 })
      expect(await b.expectFrame('thread.read', (f) => f.up_to_seq === one)).toMatchObject({ count: 2 })
      expect((await readyOf(k))?.unread).toEqual({ general: 2 })

      a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: three })
      expect(await b.expectFrame('thread.read', (f) => f.up_to_seq === three)).toMatchObject({ count: 0 })

      // a late mark below the relay's own changes nothing: the count is still the relay's
      a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: one - 1 })
      expect(await b.expectFrame('thread.read', (f) => f.up_to_seq === one - 1)).toMatchObject({ count: 0 })
      // a thread the relay holds nothing for
      a.send({ type: 'thread.read', thread_id: 'constructor', up_to_seq: 1 })
      expect(await b.expectFrame('thread.read', (f) => f.thread_id === 'constructor')).toMatchObject({ count: 0 })
    })

    it('a thread.read past the newest seq stops at it, for the other devices too, so later replies count', async () => {
      const { k, a, b, bridge, r } = await world()
      bridge.reply('general', 'seen')
      await a.expectFrame('reply', (f) => f.message.text === 'seen')
      const top = r.runtime.store.maxSeq()
      a.send({ type: 'thread.read', thread_id: 'general', up_to_seq: top + 1000 })
      const forwarded = await b.expectFrame('thread.read')
      bridge.reply('general', 'not read yet')
      await a.expectFrame('reply', (f) => f.message.text === 'not read yet')
      expect((await readyOf(k))?.unread).toEqual({ general: 1 })
      expect((await readyOf(k))?.read_upto).toEqual({ general: top })
      expect(forwarded.up_to_seq).toBe(top)
    })
  })
})

describe('queued status sticks', () => {
  // Bug hunt 2026-11-10, relay #6: the relay derives a `queued` row ("Busy with another task") 30 s after the Mac consumed
  // a message with no `seen` receipt. A `seen` that came before the 30 s cancelled the timer; one that came after it left
  // the row standing until a reply, a `status` frame from the Mac or the Mac disconnecting, and every `ready` repeated it.
  // A message that is settled late (seen, or refused by the Mac) now takes the row back, unless another message in the
  // same thread is still waiting unseen.
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('a late `seen` receipt clears the derived "Busy with another task" row', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const a = await kit(relay).connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const sent = await a.sendMessage('general', 'when you have a minute')
    await b.reaches('message', sent.id, 1)
    b.ack(sent.id, 'consumed')
    await b.sync()
    await advance(c, 31_000, 1_000)
    await waitFor(() => relay?.runtime.store.getStatus('general')?.state === 'queued', 10_000, 'derived queued row')

    b.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'seen' }) // the agent got to it 31 s in
    await b.sync()
    await a.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'seen')

    expect(relay.runtime.store.getStatus('general')?.state).not.toBe('queued')
    await b.close()
  })
})

describe('session state after bridge drop', () => {
  // BUGHUNT (presence / ephemeral state): the session module keeps the last `session.state`, `session.agents`,
  // `session.inventory`, `workers.status` and per-thread states in memory for `ready` (src/session/index.ts:17-41) and never
  // drops them when the bridge goes away. The hub resets its own `working` rows on a bridge close
  // (src/core/hub-bridge-conn.ts:95), the session module has no such hook. A Mac that drops mid-turn (lid closed, Wi-Fi
  // gone) leaves `busy: true` behind: every app that connects while the Mac is offline is told, in the same `ready` that
  // says `presence.bridge_online: false`, that the session is busy, for as long as the relay process lives.
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('`ready` does not report a busy session once the Mac is offline', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const watcher = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    b.send({
      type: 'session.state',
      state: {
        session_id: 's-1',
        source: 'hooks',
        capabilities: [],
        busy: true,
        rate_limits: [],
        surfaces: [],
        at: new Date().toISOString(),
      },
    })
    await b.sync()
    // only meaningful if the relay took the frame: the app that was connected saw it
    await watcher.expectFrame('session.state' as never)
    b.ws.terminate() // the Mac drops mid-turn
    await waitFor(() => !relay?.runtime.hub.bridgeOnline(), 10_000, 'bridge offline')

    const late = k.app()
    const ready = (await late.connect()) as unknown as {
      presence: { bridge_online: boolean }
      session_state?: { busy?: boolean }
    }
    expect(ready.presence.bridge_online).toBe(false)
    expect(ready.session_state?.busy ?? false).toBe(false)
  })
})

describe('permission explain', () => {
  // The plain explanation of a permission card on the REAL relay store and hub: the Mac sends it as a card.update after the card
  // is out; the relay keeps it with the card (so a device that connects later still has it), never lets it move the card's state
  // (a card the owner already answered stays answered, and is not reopened), and keeps the first answer.
  vi.setConfig({ testTimeout: t(20_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const READY: PermissionExplainT = {
    status: 'ready',
    tag: 'Deletes',
    mismatch: true,
    sentence: 'Claude says it tidies up, but it deletes your Downloads. Check before allowing.',
  }

  async function setup() {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
      .connect()
    const card = bridge.createCard({ thread_id: 'general', title: 'Allow Bash?', explain: { status: 'pending' } })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const explain = (e: PermissionExplainT) =>
      bridge.send({ type: 'card.update', card_id: card.id, state: 'pending', explain: e })
    const storeCard = () => relay!.runtime.store.getCard(card.id)
    return { k, app, bridge, card, explain, storeCard }
  }

  describe('the explanation never moves the card', () => {
    it('one that arrives after the owner answered leaves the card answered: the apps are told the real state, and it is not reopened', async () => {
      const { k, app, bridge, card, explain, storeCard } = await setup()
      const first = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
      await bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
      expect(storeCard()?.state).toBe('resolved')
      explain(READY)
      const seen = await app.expectFrame('card.update', (f) => f.card_id === card.id && f.explain !== undefined)
      expect(seen.state).toBe('resolved') // an older app applies the state in the frame: it must be the real one
      expect(storeCard()).toMatchObject({ state: 'resolved', explain: { status: 'pending' } }) // and nothing was kept
      await app.close()
      const back = k.app({})
      await back.connect()
      expect((back.rec.of('ready', 'in')[0]?.open_cards ?? []).some((c) => c.id === card.id)).toBe(false)
    })

    it('an explanation sent after the card is stored, so a device that connects later has it in open_cards', async () => {
      const { k, app, card, explain, storeCard } = await setup()
      explain(READY)
      await app.expectFrame('card.update', (f) => f.card_id === card.id && f.explain !== undefined)
      expect(storeCard()).toMatchObject({ state: 'pending', explain: READY })
      await app.close()
      const back = k.app({})
      await back.connect()
      const open = back.rec.of('ready', 'in')[0]?.open_cards ?? []
      expect(open.find((c) => c.id === card.id)).toMatchObject({ state: 'pending', explain: READY })
    })

    it('the first answer wins: a later one, and a return to pending, change nothing', async () => {
      const { app, card, explain, storeCard } = await setup()
      explain(READY)
      await app.expectFrame('card.update', (f) => f.card_id === card.id && f.explain?.status === 'ready')
      explain({ status: 'failed' })
      explain({ status: 'pending' })
      explain({ ...READY, tag: 'Reads files', mismatch: false, sentence: 'Lists files.' })
      await vi.waitFor(() => expect(app.rec.of('card.update', 'in').length).toBeGreaterThanOrEqual(4), {
        timeout: t(10_000),
      })
      expect(storeCard()?.explain).toEqual(READY)
    })
  })
})

describe('v6fu review', () => {
  // Review of PR #100 (v6 follow-ups), relay hub: the REAL hub with FakeApp in front and FakeBridge behind.
  vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const inFrames = (a: FakeApp) => a.rec.frames.filter((r) => r.direction === 'in').map((r) => r.raw)
  /** Everything this socket sent before this has been handled by the relay (and what the relay sent to it before the answer has arrived): the relay answers one socket's frames in order. */
  const handled = async (s: FakeApp | FakeBridge) => {
    const nonce = `after-${Math.random().toString(36).slice(2, 10)}`
    if ('device' in s) s.send(mkFrame('ping', { nonce }))
    else s.send({ type: 'ping', nonce })
    await s.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
  }
  const bridgeIn = (b: FakeBridge) => b.rec.frames.filter((r) => r.direction === 'in').map((r) => r.raw)

  async function world() {
    const clock = fakeClock()
    relay = await startTestRelay({ clock })
    const k = kit(relay)
    const app = await k.connectedApp()
    const other = await k.connectedApp()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
      .connect()
    return { clock, app, other, bridge }
  }

  describe('media.fetch cannot reach a stored frame (re-review)', () => {
    it("a fetch that reuses a card.resolve frame id, and the Mac's refusal of it, leave a resolved card resolved", async () => {
      const { clock, app, bridge } = await world()
      const card = bridge.createCard({ thread_id: 'general', title: 'Already acting' })
      await app.expectFrame('card.create', (f) => f.card.id === card.id)
      const resolve = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
      await bridge.expectFrame('card.resolve', (f) => f.id === resolve.id, { direction: 'in' })
      // A stolen session sends an unsigned media.fetch that names the resolve frame's id. The Mac refuses an unsigned fetch.
      app.send({ ...mkFrame('media.fetch', {}, clock.iso()), id: resolve.id, media_id: newId('md') })
      // the relay refuses the fetch itself (the id is a stored frame's): seen, not assumed
      await app.expectFrame('error', (f) => f.ref === resolve.id, { direction: 'in' })
      // and the Mac's receipt of the resolve is in: while the resolve is still queued, a refusal of its id would put the card back
      await waitFor(
        () => relay?.runtime.store.outboxRow(String(resolve.id)) === undefined,
        5000,
        'the resolve consumed',
      )
      bridge.send(
        mkFrame('error', {
          ref: resolve.id,
          code: 'bad_frame',
          message: 'Update the Talos app to load older files.',
        }) as never,
      )
      // relay-side start point: the relay has handled the refusal (both sockets answer a ping in order), then a quiet window
      await handled(bridge)
      await handled(app)
      await sleep(t(150))
      expect(
        inFrames(app).filter((f) => f.type === 'card.update' && f.card_id === card.id && f.state === 'pending'),
      ).toEqual([])
      expect(bridgeIn(bridge).filter((f) => f.type === 'media.fetch')).toEqual([])
    })
  })
})
