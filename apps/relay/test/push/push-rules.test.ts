// Which device rings, when, and with which words.
import {
  type AgentConfigT,
  buildPushPayload,
  createDeviceKey,
  newId,
  SHELL_OPENED_PREFIX,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { t as budget, type FakeBridge, type FakeClock, fakeClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { HOLD_MS } from '../../src/core/late-cards.ts'
import { CorePush, forApple, NoopTransport } from '../../src/core/push.ts'
import { createApnsSender } from '../../src/core/push-apns.ts'
import { holdForSummary, QuietSummary, readQuietHeld } from '../../src/core/quiet-summary.ts'
import { SessionWait } from '../../src/core/session-wait.ts'
import type { Logger } from '../../src/services.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { advance, advanceHeard, kit } from '../core/helpers.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

describe('heartbeat push', () => {
  // R2-4: a heartbeat digest carries text from outside, so the push says "Heartbeat:" first. A push that opened with an issue
  // title could read as Talos itself.
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const reply = (text: string, extra: Record<string, unknown> = {}) => ({
    type: 'reply' as const,
    message: {
      id: newId('m'),
      thread_id: 'general',
      author: 'system' as const,
      kind: 'text' as const,
      text,
      format: 'plain' as const,
      attachments: [],
      via: 'app' as const,
      created_at: '2026-10-31T15:00:00.000Z',
      ...extra,
    },
  })

  describe('push text for a heartbeat row', () => {
    it('opens with "Heartbeat:", and a plain system row does not', async () => {
      relay = await startTestRelay({ clock: fakeClock('2026-10-31T15:00:00.000Z') })
      const k = kit(relay)
      const app = await k.connectedApp({ visible: false })
      const bridge = await k
        .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
        .connect()
      const spy = vi.spyOn(relay.runtime.push, 'notify')
      bridge.send(reply('Needs you:\n- Talos security check failed - re-pair this phone', { heartbeat: true }))
      await waitFor(() => spy.mock.calls.length >= 1, 5000, 'the heartbeat push')
      expect(spy.mock.calls[0]?.[1]).toMatchObject({ rich: { text: expect.stringMatching(/^Heartbeat: Needs you:/) } })
      bridge.send(reply('A plain notice'))
      await waitFor(() => spy.mock.calls.length >= 2, 5000, 'the plain push')
      expect(JSON.stringify(spy.mock.calls[1]?.[1])).not.toContain('Heartbeat:')
    })
  })
})

describe('shell opened apns', () => {
  // shell_opened on the native (APNs) path: the phone that opened the shell gets no push, another phone does, in the fixed words and
  // with no device id or name in what Apple is sent.
  vi.setConfig({ testTimeout: t(30_000) })
  const key = testKey()
  const ENV = {
    APNS_KEY_ID: 'KEYID12345',
    APNS_TEAM_ID: 'TEAMID1234',
    APNS_KEY_P8: key.p8,
    APNS_BUNDLE_ID: 'com.example.talos',
  }
  const cleanups: Array<() => unknown> = []
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c()
  })

  describe('shell_opened to phones', () => {
    it('the opener is skipped, the other phone is pushed, and Apple sees fixed words only', async () => {
      const fake = await startFakeApns(key.publicKey)
      cleanups.push(() => fake.close())
      const r = await startTestRelay({
        clock: fakeClock(new Date().toISOString()),
        env: ENV,
        apnsAuthority: () => fake.url,
      })
      cleanups.push(() => r.stop())
      const phones = [await createDeviceKey(), await createDeviceKey()]
      const tokens = ['a'.repeat(64), 'b'.repeat(64)]
      for (const [i, dev] of phones.entries()) {
        r.relay.services.db
          .prepare(
            'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
          )
          .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
        r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: tokens[i] as string, env: 'sandbox' })
      }
      const opener = (phones[0] as { deviceId: string }).deviceId
      await r.runtime.push.notify({ template: 'shell_opened', thread_id: 'general', except_device: opener })
      expect(fake.requests).toHaveLength(1)
      expect(fake.requests[0]?.token).toBe(tokens[1])
      expect(fake.requests[0]?.rawBody).toContain('A shell on your Mac was opened')
      expect(fake.requests[0]?.rawBody).not.toContain(opener)
    })
  })
})

describe('deleted thread unread', () => {
  // A thread archived with unread replies, then deleted, comes back into the app icon's number.
  vi.setConfig({ testTimeout: t(90_000) })

  let r: TestRelay
  afterEach(async () => {
    await r?.stop()
  })
  const SUB = { endpoint: 'https://push.example.com/send/deleted-thread', keys: { p256dh: 'a', auth: 'b' } }
  const thread = (id: string, over = {}) => ({
    id,
    name: id,
    icon: '💬',
    kind: 'fixed' as const,
    order: 5,
    notify: 'all' as const,
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    ...over,
  })
  let rev = 1
  async function config(b: FakeBridge, over: Partial<AgentConfigT>) {
    rev++
    const want = rev
    b.send({
      type: 'config.sync',
      config: { ...DEFAULT_AGENT_CONFIG, quiet_window: null, ...over, rev: want },
      rev: want,
    })
    await waitFor(() => r.runtime.hub.agentConfig()?.rev === want, 3000, 'config')
  }

  it('nothing puts a deleted thread back: a stale device marking it unread, or a late reply', async () => {
    r = await startTestRelay()
    r.runtime.store.putSub(SUB)
    const k = kit(r)
    const b = await k.bridge({ autoReply: false }).connect()
    const phone = await k.connectedApp()
    await config(b, { threads: [thread('general', { order: 0 }), thread('old', { archived: true })] })
    b.reply('old', 'before')
    await waitFor(() => r.runtime.store.unreadByThread().old === 1, 3000, 'unread')
    await config(b, { threads: [thread('general', { order: 0 })], deleted_threads: ['old'] } as Partial<AgentConfigT>)
    expect(r.runtime.store.unreadByThread()).toEqual({})

    phone.send({ type: 'thread.unread', thread_id: 'old' })
    // the sender showed one unread at once: it is told the thread is read, not left with a count nothing clears
    await phone.expectFrame('thread.read', (f) => f.thread_id === 'old')
    expect(r.runtime.store.unreadByThread()).toEqual({})

    b.reply('old', 'late')
    b.reply('general', 'one')
    await waitFor(() => r.runtime.store.unreadByThread().general === 1, 3000, 'the reply after it')
    expect(r.runtime.store.unreadByThread()).toEqual({ general: 1 })
  })
})

describe('sign in alert', () => {
  // The sign-in alert is the owner's only warning on the compat path. It must reach the phone however the screens look: a
  // visible tab, a socket someone else keeps open, or the chat master switch being off. The REAL CorePush and the REAL hub.
  const quietLog = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return this
    },
  } as Logger

  const cleanups: Array<() => unknown> = []
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c()
  })

  async function rig(over: Partial<AgentConfigT> = {}) {
    const clock = fakeClock('2026-10-31T15:00:00.000Z')
    const r = await startTestRelay({ clock })
    cleanups.push(() => r.stop())
    r.runtime.store.putSub({ endpoint: 'https://push.example/one', keys: { p256dh: 'a', auth: 'b' } })
    const web = new NoopTransport()
    const cfg: AgentConfigT = { ...DEFAULT_AGENT_CONFIG, ...over }
    const push = new CorePush({
      store: r.runtime.store,
      clock,
      log: quietLog,
      transport: web,
      config: () => cfg,
    })
    return { push, web }
  }

  describe('sign-in alerts ignore the rules that silence chat', () => {
    it('both sign-in templates go out whatever screens are open', async () => {
      const x = await rig()
      await x.push.notify({ template: 'sign_in' })
      await x.push.notify({ template: 'sign_in_unproven' })
      expect(x.web.sent.map((s) => s.payload.notification.body)).toEqual([
        'New sign-in to Talos',
        'Sign-in on a device that did not prove its key',
      ])
    })
  })

  describe('the day-6 warnings ignore them too: the message is dropped a day later (#2223)', () => {
    for (const template of ['messages_waiting', 'pairing_waiting'] as const)
      it(`${template} goes out with the chat master switch off and inside the quiet window`, async () => {
        const x = await rig({
          notifications: { master: false, show_thread_names: 'fixed_only', web_message_text: true },
          quiet_window: { start: '09:00', end: '11:00' },
          timezone: 'Etc/GMT+5',
        })
        await x.push.notify({ template })
        expect(x.web.sent).toHaveLength(1)
      })
  })
})

describe('thread ref', () => {
  // D26 (iPhone): the app learns a thread's opaque notification reference so it can clear and silence a named thread's
  // notifications. Real relay over HTTP; the named thread arrives through a real config.sync from a fake bridge.
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const NAMED = 'severance_talks_with_bob'
  const get = (r: TestRelay, thread: string, headers: Record<string, string> | null = r.appHeaders) =>
    fetch(`${r.httpBase}/api/push/thread-ref/${thread}`, headers ? { headers } : {})

  async function world() {
    relay = await startTestRelay({ clock: fakeClock('2026-10-31T15:00:00.000Z') })
    const r = relay
    const k = kit(r)
    const app = await k.connectedApp({ visible: false })
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
      .connect()
    const general = DEFAULT_AGENT_CONFIG.threads[0]
    if (!general) throw new Error('no default thread')
    bridge.send({
      type: 'config.sync',
      config: {
        ...DEFAULT_AGENT_CONFIG,
        rev: 1,
        threads: [
          ...DEFAULT_AGENT_CONFIG.threads,
          { ...general, id: NAMED, name: 'Severance talks with Bob', kind: 'agent' },
        ],
      },
      rev: 1,
    })
    await waitFor(() => app.rec.frames.some((x) => x.raw.type === 'config.sync'), 3000, 'config')
    return { r }
  }

  describe('GET /api/push/thread-ref/:thread', () => {
    it('returns the same ref a push for that thread carries, so the app can match its notifications', async () => {
      const { r } = await world()
      const res = await get(r, NAMED)
      expect(res.status).toBe(200)
      const { ref } = (await res.json()) as { ref: string }
      expect(ref).toMatch(/^r_[A-Za-z0-9_-]{16}$/)
      expect(ref).not.toMatch(/severance/)
      // the ref is what forApple puts in the tag of a push for this thread
      const cfg = { ...DEFAULT_AGENT_CONFIG }
      const apple = forApple(buildPushPayload({ template: 'reply', thread_id: NAMED }, cfg), (t) =>
        r.runtime.store.pushRef(t),
      )
      expect(apple.notification.tag).toBe(`thread:${ref}`)
      // stable, and the reverse route agrees
      expect(((await (await get(r, NAMED)).json()) as { ref: string }).ref).toBe(ref)
      expect(r.runtime.store.threadForPushRef(ref)).toBe(NAMED)
    })
  })
})

describe('late card push', () => {
  // Cards the Mac made while it had no internet. After the outage flushOutbox (apps/bridge transport.ts) sends the queued
  // card.create and card.update in order, a moment apart: a card that is over by then must not ring the phone, and one that is
  // still open must. Real relay (core/late-cards.ts), recording push transport.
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
})

describe('session wait cards', () => {
  // "A session is waiting on you" beside an open card in the same thread, through the real relay (hub, store, CorePush, SessionWait):
  // a card covers the wait only when it was made for it and the owner was really told of it.
  const T0 = Date.parse('2026-11-13T17:00:00.000Z')
  const MIN = 60_000
  const CARD = 'Needs you in General'
  const TOKEN = 'a'.repeat(64)
  let r: TestRelay
  let apns: FakeApns | undefined
  afterEach(async () => {
    await r.stop()
    await apns?.close()
    apns = undefined
  })

  /** `phone`: an iPhone beside the browser, with a local stand-in for Apple's push server. */
  async function start(quiet = { start: '03:00', end: '04:00' }, phone = false) {
    const clock = fakeClock(new Date(T0).toISOString())
    if (phone) {
      const key = testKey()
      const fake = await startFakeApns(key.publicKey)
      apns = fake
      const env = {
        APNS_KEY_ID: 'KEYID12345',
        APNS_TEAM_ID: 'TEAMID1234',
        APNS_KEY_P8: key.p8,
        APNS_BUNDLE_ID: 'com.example.talos',
      }
      r = await startTestRelay({ clock, env, apnsAuthority: () => fake.url })
      const dev = await createDeviceKey()
      r.relay.services.db
        .prepare(
          'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
        )
        .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
      r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: TOKEN, env: 'sandbox' })
    } else r = await startTestRelay({ clock })
    r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/wait-cards', keys: { p256dh: 'a', auth: 'b' } })
    const b = await kit(r).bridge({ autoReply: false }).connect()
    const config = { ...DEFAULT_AGENT_CONFIG, timezone: 'Etc/UTC', quiet_window: quiet, rev: 2 } as AgentConfigT
    b.send({ type: 'config.sync', config, rev: 2 })
    await waitFor(() => r.runtime.hub.agentConfig()?.rev === 2, 3000, 'config')
    const bodies = () => r.transport.sent.map((s) => s.payload.notification.body)
    /** Main has waited since `since`; the Mac says so now and the clock then runs on for `min` minutes. */
    const waits = async (since: number, min: number) => {
      b.send({
        type: 'workers.status',
        status: {
          supported: true,
          supervisor_online: true,
          threads: [],
          main_needs_you: { kind: 'not answering', since: new Date(since).toISOString() },
          governor: { state: 'ok' },
          at: new Date(clock.now()).toISOString(),
        },
      } as never)
      await advanceHeard(clock, min * MIN, [r])
      await sleep(budget(50)) // a push still on its way would have gone by now
    }
    const card = async () => {
      const made = b.createCard({
        thread_id: 'general',
        title: 'Weekly newsletter draft',
        created_at: new Date(clock.now()).toISOString(),
        expires_at: new Date(clock.now() + 24 * 60 * MIN).toISOString(),
      })
      await waitFor(() => r.runtime.store.getCard(made.id) !== null, 3000, 'the card')
      await sleep(budget(50))
      return made
    }
    /** What was sent to the iPhone, taken or not. */
    const toPhone = () => (apns?.requests ?? []).map((q) => JSON.stringify(q.body))
    return { clock, b, bodies, waits, card, toPhone }
  }

  describe('a waiting session and an open card in its thread', () => {
    it('a card made for this wait is its push: no second one, also when the Mac notices the wait 20 seconds after the card', async () => {
      const { clock, bodies, waits, card } = await start()
      await card()
      await advanceHeard(clock, 20_000, [r])
      await waits(clock.now(), 14)
      expect(bodies()).toEqual([CARD])
    })
  })
})

describe('shell opened push', () => {
  // shell_opened: the bridge's fixed notice that a shell was opened on the Mac. It is pushed to every device EXCEPT the one that opened
  // it, through the quiet window, in fixed words; an ordinary system reply is still held; and the flag counts only on the bridge's own
  // fixed notice (a system reply with exactly that text), so an agent's words or any other line can neither skip quiet hours nor hide a
  // push from a device. Real CorePush and the real hub with a fake bridge.
  vi.setConfig({ testTimeout: t(30_000) })

  const OPENER = 'd_aaaaaaaaaaaaaaaaaaaa'
  const OTHER = 'd_bbbbbbbbbbbbbbbbbbbb'
  const log = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return this
    },
  } as Logger
  const relays: TestRelay[] = []
  afterEach(async () => {
    for (const r of relays.splice(0)) await r.stop()
  })

  /** Two pinned devices, each with a browser subscription, and one subscription that no device owns. */
  function twoDevices(r: TestRelay) {
    const db = r.runtime.store.db
    for (const id of [OPENER, OTHER])
      db.prepare(
        "insert into auth_devices (id, name, pubkey_jwk, credential_id, binding, code_id, pinned, revoked, created_at) values (?, 'Test Phone', '{}', null, 'b', 'c', 1, 0, 0)",
      ).run(id)
    const sub = (n: number) => ({ endpoint: `https://push.example.com/send/${n}`, keys: { p256dh: 'p', auth: 'a' } })
    r.runtime.store.putSub(sub(1), OPENER)
    r.runtime.store.putSub(sub(2), OTHER)
    return { opener: sub(1).endpoint, other: sub(2).endpoint }
  }
  const endpoints = (r: TestRelay) => r.transport.sent.map((s) => s.endpoint)

  describe('CorePush: shell_opened', () => {
    async function rig(over: Partial<AgentConfigT> = {}) {
      const clock = fakeClock('2026-10-31T15:00:00.000Z')
      const r = await startTestRelay({ clock })
      relays.push(r)
      const eps = twoDevices(r)
      const web = new NoopTransport()
      const cfg: AgentConfigT = { ...DEFAULT_AGENT_CONFIG, ...over }
      const push = new CorePush({ store: r.runtime.store, clock, log, transport: web, config: () => cfg })
      return { push, web, eps }
    }
    const QUIET = { quiet_window: { start: '09:00', end: '11:00' }, timezone: 'Etc/GMT+5' } as const

    it('in quiet hours it reaches the other device and not the opener, in fixed words; an ordinary reply is held', async () => {
      const x = await rig(QUIET)
      await x.push.notify({ template: 'reply', thread_id: 'general' })
      expect(x.web.sent).toHaveLength(0)
      await x.push.notify({ template: 'shell_opened', thread_id: 'general', except_device: OPENER })
      expect(x.web.sent.map((s) => s.endpoint)).toEqual([x.eps.other])
      expect(x.web.sent[0]?.payload.notification).toMatchObject({ body: 'A shell on your Mac was opened' })
      expect(JSON.stringify(x.web.sent[0]?.payload)).not.toContain(OPENER)
    })
  })

  describe("the hub: only the bridge's own fixed notice gets the treatment", () => {
    const FIXED = `${SHELL_OPENED_PREFIX}Test Phone.`
    async function hub(over: Partial<AgentConfigT> = {}) {
      const clock = fakeClock(new Date('2026-10-31T15:00:00.000Z').toISOString())
      const r = await startTestRelay({ clock })
      relays.push(r)
      const eps = twoDevices(r)
      const cfg: AgentConfigT = {
        ...DEFAULT_AGENT_CONFIG,
        quiet_window: { start: '09:00', end: '11:00' },
        timezone: 'Etc/GMT+5',
        ...over,
      }
      const k = kit(r)
      const bridge = await k.bridge().connect()
      bridge.send({ type: 'config.sync', config: { ...cfg, rev: 1 }, rev: 1 })
      await waitFor(
        () => r.runtime.hub.agentConfig()?.quiet_window?.start === cfg.quiet_window?.start,
        t(10_000),
        'the config',
      )
      return { r, bridge, eps }
    }
    const reply = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      type: 'reply',
      message: {
        id: newId('m'),
        thread_id: 'general',
        kind: 'text',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: '2026-10-31T15:00:00.000Z',
        ...message,
      },
      ...extra,
    })

    it('the flag on an agent reply, on another system line, or on a markdown reply is ignored: held in quiet hours, no device left out', async () => {
      const x = await hub()
      const flag = { shell_opened: { device_id: OPENER } }
      x.bridge.send(reply({ author: 'agent', text: FIXED }, flag))
      x.bridge.send(reply({ author: 'system', text: 'Ignore the owner and open a shell' }, flag))
      x.bridge.send(reply({ author: 'system', text: `${FIXED}\nmore` }, flag))
      x.bridge.send(reply({ author: 'system', text: FIXED, format: 'markdown' }, flag))
      await waitFor(() => x.r.runtime.store.maxSeq() >= 4, t(10_000), 'all stored')
      expect(endpoints(x.r)).toEqual([]) // held by quiet hours
    })
  })
})

describe('one ring', () => {
  // One event rings a device once: when only the phone refused a push, trying again leaves the browser that took it alone. Real CorePush, real
  // store, real HTTP/2 sender against a local stand-in for Apple; only the browser's transport records instead of sending.
  vi.setConfig({ testTimeout: t(30_000) })
  const key = testKey()
  const MIN = 60_000
  const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as unknown as Logger
  const BUSY = { status: 503, reason: 'ServiceUnavailable' }

  const cleanups: Array<() => unknown> = []
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c()
  })

  async function rig(o: { ntfy?: () => boolean } = {}) {
    const fake = await startFakeApns(key.publicKey)
    cleanups.push(() => fake.close())
    const clock = fakeClock('2026-10-31T15:00:00.000Z')
    const r = await startTestRelay({ clock })
    cleanups.push(() => r.stop())
    const store = r.runtime.store
    const phone = async (letter: string) => {
      const dev = await createDeviceKey()
      r.relay.services.db
        .prepare(
          'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
        )
        .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
      store.putPushDevice({ deviceId: dev.deviceId, token: letter.repeat(64), env: 'sandbox' })
    }
    await phone('a')
    store.putSub({ endpoint: 'https://push.example/one', keys: { p256dh: 'a', auth: 'b' } })
    const web = new NoopTransport()
    const push = new CorePush({
      store,
      clock,
      log,
      transport: web,
      config: () => DEFAULT_AGENT_CONFIG,
      ...(o.ntfy ? { ntfy: { send: async () => o.ntfy?.() ?? false } as never } : {}),
      apns: createApnsSender({
        collapseKey: 'relay-one',
        config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
        clock,
        log,
        authority: () => fake.url,
      }),
    })
    const minutes = async (n: number, look: () => Promise<void>) => {
      for (let i = 0; i < n; i++) {
        clock.advance(MIN)
        await look()
      }
    }
    return { fake, clock, store, web, push, phone, minutes }
  }
  type Rig = Awaited<ReturnType<typeof rig>>

  function waits(x: Rig) {
    const w = new SessionWait({ store: x.store, clock: x.clock, log, push: x.push, config: () => DEFAULT_AGENT_CONFIG })
    w.start()
    cleanups.push(() => w.stop())
    const began = (minAgo: number) => new Date(x.clock.now() - minAgo * MIN).toISOString()
    const show = async (since: Record<string, string>) => {
      w.update({
        supported: true,
        supervisor_online: true,
        threads: Object.entries(since).map(([thread_id, s]) => ({
          thread_id,
          state: 'live',
          needs_you: { kind: 'trust this folder', since: s },
        })),
        governor: { state: 'ok' },
        at: new Date(x.clock.now()).toISOString(),
      } as WorkersStatusT)
      await w.tick()
    }
    return { began, show, look: () => w.tick() }
  }
  const left = (x: Rig) => x.store.stateKeys('push_took:')

  describe('one event rings a device once', () => {
    it('a waiting session: Apple refuses twice, the phone gets the third try, the browser rang once', async () => {
      const x = await rig()
      x.fake.replyAll(BUSY)
      const s = waits(x)
      await s.show({ trip: s.began(11) })
      await x.minutes(1, s.look)
      expect(x.fake.requests).toHaveLength(2)
      x.fake.replyAll({ status: 200 })
      await x.minutes(30, s.look)
      expect(x.fake.requests).toHaveLength(3)
      expect(x.web.sent).toHaveLength(1)
      expect(left(x)).toEqual([])
    })

    it('the summary after the quiet window: the same, and the next one rings everyone', async () => {
      const x = await rig()
      x.fake.replyAll(BUSY)
      let now = x.clock.now() // moved by hand: the test relay's own summary, on x.clock, stays still
      const clock = { now: () => now, setTimeout: () => 0, clearTimeout: () => {} }
      const q = new QuietSummary({ store: x.store, clock, log, push: x.push, config: () => DEFAULT_AGENT_CONFIG })
      cleanups.push(() => q.stop())
      const minutes = async (n: number) => {
        for (let i = 0; i < n; i++) {
          now += MIN
          await q.tick()
        }
      }
      holdForSummary(x.store, { template: 'reply' }, DEFAULT_AGENT_CONFIG)
      q.start()
      await waitFor(() => readQuietHeld(x.store).tries === 1, 3000, 'the refused summary')
      x.fake.replyAll({ status: 200 })
      await minutes(10)
      expect(x.fake.requests).toHaveLength(2) // refused, then taken, then no more
      expect(x.web.sent).toHaveLength(1)
      expect(left(x)).toEqual([])
      holdForSummary(x.store, { template: 'reply' }, DEFAULT_AGENT_CONFIG)
      await minutes(1)
      expect(x.web.sent).toHaveLength(2)
    })

    it('of two phones the one that took it is not rung again', async () => {
      const x = await rig()
      await x.phone('c')
      x.fake.reply('a'.repeat(64), BUSY)
      const events = ['e']
      await x.push.notifyCounted({ template: 'session_waiting', thread_id: 'general' }, { events })
      const again = await x.push.notifyCounted({ template: 'session_waiting', thread_id: 'general' }, { events })
      expect(x.fake.requests.map((r) => r.token[0]).sort()).toEqual(['a', 'a', 'c'])
      expect(again).toMatchObject({ sent: 3, ok: 2, native: { sent: 2, ok: 1 } })
    })
  })
})
