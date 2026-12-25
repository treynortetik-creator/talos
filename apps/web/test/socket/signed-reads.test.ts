// @vitest-environment node
import { type MessageT, newId, newUlid, verifyOwnerFrame } from '@talos-app/protocol'
import { assertWebSentOnlyValidFrames, FakeBridge, FakeRelay, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TalosClientError } from '../../src/lib/client.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { makeView, viewReply } from '../apps/helpers.ts'

// Review of PR #100 (v6 follow-ups), the socket client against FakeRelay + FakeBridge: signed media.fetch, the clamped
// relay clock, and history pages nobody asked for.
describe('v6fu review', () => {
  let relay: FakeRelay | undefined
  let bridge: FakeBridge | undefined
  let client: SocketClient | undefined
  afterEach(async () => {
    client?.close()
    await bridge?.close()
    await relay?.stop()
  })

  async function start(now: () => number = Date.now) {
    relay = await new FakeRelay().start()
    bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey, features: ['search/1'] }).connect()
    const c = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      now,
    })
    client = c
    await c.ensureDevice()
    await c.start({ pinned: true })
    await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
    await waitFor(() => c.store.getState().presence.bridge_online, 4000, 'bridge online')
    return c
  }

  const fromApp = (type: string) =>
    (relay as FakeRelay).frames.filter((f) => f.direction === 'from_app' && f.raw.type === type).map((f) => f.raw)

  const msg = (thread: string, text: string): MessageT => ({
    id: newId('m'),
    thread_id: thread,
    author: 'agent',
    kind: 'text',
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
    seq: 5,
  })

  describe('media.fetch is signed by the device key (finding 1)', () => {
    it('goes out with device_id and an osig that verifies, and the Mac refusal shows no "security check" row', async () => {
      const c = await start()
      const key = await c.deviceKey()
      if (!key) throw new Error('no key')
      const mediaId = newId('md')
      c.fetchMedia(mediaId)
      await waitFor(() => fromApp('media.fetch').length === 1, 3000, 'media.fetch')
      const raw = fromApp('media.fetch')[0] as Record<string, unknown>
      expect(raw.media_id).toBe(mediaId)
      expect(raw.device_id).toBe(key.deviceId)
      expect(await verifyOwnerFrame(raw, key.publicJwk)).toBe(true)
      // the Mac says no (an old Mac, or a clock problem): the owner sees no alarm row for it
      const before = JSON.stringify(c.store.getState().messages)
      ;(relay as FakeRelay).sendToApps(
        mkFrame('error', { ref: raw.id, code: 'sig_invalid', message: 'signature check failed' }) as never,
      )
      await sleep(t(200))
      expect(JSON.stringify(c.store.getState().messages)).toBe(before)
    })

    it('does nothing while the device is not pinned (nothing the Mac would accept can be signed)', async () => {
      relay = await new FakeRelay().start()
      const c = createSocketClient({
        storage: createMemoryStorage(),
        wsUrl: `${relay.wsBase}/ws`,
        backoff: { baseMs: 20, maxMs: 40 },
        isOnline: () => true,
      })
      client = c
      await c.ensureDevice()
      await c.start({ pinned: false })
      await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
      c.fetchMedia(newId('md'))
      await sleep(t(300))
      expect(fromApp('media.fetch')).toHaveLength(0)
    })
  })

  describe('media.fetch asked before the socket is ready is sent when it is (not silently dropped)', () => {
    it('an ask made right after start(), before the ready frame, goes out once the connection is up', async () => {
      relay = await new FakeRelay().start()
      const c = createSocketClient({
        storage: createMemoryStorage(),
        wsUrl: `${relay.wsBase}/ws`,
        backoff: { baseMs: 20, maxMs: 40 },
        isOnline: () => true,
      })
      client = c
      await c.ensureDevice()
      await c.start({ pinned: true })
      const mediaId = newId('md')
      c.fetchMedia(mediaId) // a cached chip mounted and probed before the socket finished connecting
      expect(c.store.getState().connection).not.toBe('online')
      await waitFor(() => fromApp('media.fetch').length === 1, 4000, 'media.fetch after ready')
      expect((fromApp('media.fetch')[0] as Record<string, unknown>).media_id).toBe(mediaId)
      await sleep(t(150))
      expect(fromApp('media.fetch')).toHaveLength(1) // sent once, not on every later frame
    })

    it('an ask made before the device is pinned is sent when it is pinned', async () => {
      relay = await new FakeRelay().start()
      const c = createSocketClient({
        storage: createMemoryStorage(),
        wsUrl: `${relay.wsBase}/ws`,
        backoff: { baseMs: 20, maxMs: 40 },
        isOnline: () => true,
      })
      client = c
      await c.ensureDevice()
      await c.start({ pinned: false })
      await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
      const mediaId = newId('md')
      c.fetchMedia(mediaId)
      await sleep(t(200))
      expect(fromApp('media.fetch')).toHaveLength(0)
      c.setPinned(true)
      await waitFor(() => fromApp('media.fetch').length === 1, 4000, 'media.fetch after pin')
    })

    it("an ask made before the device is pinned is sent when the Mac's own frame pins it", async () => {
      relay = await new FakeRelay().start()
      const c = createSocketClient({
        storage: createMemoryStorage(),
        wsUrl: `${relay.wsBase}/ws`,
        backoff: { baseMs: 20, maxMs: 40 },
        isOnline: () => true,
      })
      client = c
      await c.ensureDevice()
      await c.start({ pinned: false })
      await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
      const key = await c.deviceKey()
      if (!key) throw new Error('no key')
      const mediaId = newId('md')
      c.fetchMedia(mediaId)
      const pin = (device_id: string, ok: boolean) =>
        (relay as FakeRelay).sendToApps(mkFrame('device.pinned', { device_id, ok }) as never)
      pin(`d_${'a'.repeat(20)}`, true) // another device's pin is not this one's
      pin(key.deviceId, false) // the Mac said no
      await sleep(t(200))
      expect(fromApp('media.fetch')).toHaveLength(0)
      pin(key.deviceId, true)
      await waitFor(() => fromApp('media.fetch').length === 1, 4000, 'media.fetch after the pin frame')
      expect((fromApp('media.fetch')[0] as Record<string, unknown>).media_id).toBe(mediaId)
      pin(key.deviceId, true)
      await sleep(t(200))
      expect(fromApp('media.fetch'), 'sent once').toHaveLength(1)
    })
  })

  describe('media.fetch whose socket goes while it is being signed', () => {
    it('is asked again once the connection is back, exactly once', async () => {
      const c = await start()
      const mediaId = newId('md')
      c.fetchMedia(mediaId)
      c.reconnect() // lets go of the socket at once: the signing below finishes with nowhere to send
      await waitFor(() => c.store.getState().connection === 'online', 4000, 'online again')
      await waitFor(() => fromApp('media.fetch').length >= 1, 4000, 'media.fetch after the reconnect')
      await sleep(t(200))
      expect(fromApp('media.fetch')).toHaveLength(1)
      expect((fromApp('media.fetch')[0] as Record<string, unknown>).media_id).toBe(mediaId)
    })
  })

  describe('media.fetch of a session that was signed out while it was being signed', () => {
    it('is not sent by the next session', async () => {
      const c = await start()
      c.fetchMedia(newId('md'))
      c.close() // sign-out: the signing below finishes with a closed client
      await sleep(t(100))
      await c.ensureDevice()
      await c.start({ pinned: true })
      await waitFor(() => c.store.getState().connection === 'online', 4000, 'online again')
      await sleep(t(200))
      expect(fromApp('media.fetch')).toHaveLength(0)
    })

    it('a sign that finishes after the NEXT session has started sends nothing and queues nothing', async () => {
      const c = await start()
      // hold the signature until the second session is up: the sign began in the first one
      let release: () => void = () => {}
      const gate = new Promise<void>((r) => {
        release = r
      })
      const real = crypto.subtle.sign.bind(crypto.subtle)
      const spy = vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...a: Parameters<typeof real>) => {
        await gate
        return real(...a)
      })
      try {
        c.fetchMedia(newId('md'))
        c.close()
        await c.ensureDevice()
        await c.start({ pinned: true })
        await waitFor(() => c.store.getState().connection === 'online', 4000, 'second session online')
        release()
        await sleep(t(300))
        expect(fromApp('media.fetch')).toHaveLength(0)
      } finally {
        release()
        spy.mockRestore()
      }
    })

    it('what an earlier session left waiting before it closed is dropped too', async () => {
      const c = await start()
      c.reconnect()
      c.fetchMedia(newId('md')) // asked while the socket is down: waits in the pending set
      c.close()
      await c.ensureDevice()
      await c.start({ pinned: true })
      await waitFor(() => c.store.getState().connection === 'online', 4000, 'online again')
      await sleep(t(200))
      expect(fromApp('media.fetch')).toHaveLength(0)
    })
  })

  describe('the relay clock moves our signatures by at most an hour (finding 4)', () => {
    it('a phone 30 days behind the relay signs within an hour of its own clock, not 30 days ahead of it', async () => {
      const skew = -30 * 86_400_000
      const phoneNow = () => Date.now() + skew
      const c = await start(phoneNow)
      void c.loadHistory('general', 5).catch(() => {})
      await waitFor(() => fromApp('history.request').length === 1, 3000, 'history.request')
      const raw = fromApp('history.request')[0] as Record<string, unknown>
      expect(Math.abs(Date.parse(String(raw.ts)) - phoneNow())).toBeLessThanOrEqual(3600_000 + 10_000)
    })

    it('a small honest skew (6 minutes) is still fully corrected', async () => {
      const c = await start(() => Date.now() - 6 * 60_000)
      void c.loadHistory('general', 5).catch(() => {})
      await waitFor(() => fromApp('history.request').length === 1, 3000, 'history.request')
      const raw = fromApp('history.request')[0] as Record<string, unknown>
      expect(Math.abs(Date.parse(String(raw.ts)) - Date.now())).toBeLessThan(10_000)
    })
  })

  describe('a history.page nobody asked for is dropped (finding 6)', () => {
    it('an unsolicited page does not rewrite a cached row or add an owner row', async () => {
      const c = await start()
      const real = msg('general', 'what the agent really said')
      ;(relay as FakeRelay).sendToApps(mkFrame('reply', { message: real }) as never)
      await waitFor(() => (c.store.getState().messages.general ?? []).some((m) => m.id === real.id), 3000, 'cached')
      const forged = [
        { ...real, text: 'REWRITTEN BY RELAY' },
        { ...msg('general', 'I approve wiring the money'), author: 'owner' as const },
      ]
      ;(relay as FakeRelay).sendToApps(
        mkFrame('history.page', {
          request_id: newUlid(),
          thread_id: 'general',
          messages: forged,
          has_more: false,
        }) as never,
      )
      await sleep(t(300))
      const text = JSON.stringify(c.store.getState().messages.general)
      expect(text).toContain('what the agent really said')
      expect(text).not.toContain('REWRITTEN')
      expect(text).not.toContain('wiring the money')
    })

    it('an answer to our request is merged, but only its own thread rows', async () => {
      const c = await start()
      const p = c.loadHistory('general', 5)
      const req = await (bridge as FakeBridge).expectFrame('history.request', () => true, { direction: 'in' })
      const mine = msg('general', 'legit older row')
      const stray = msg('work', 'row from another thread')
      ;(bridge as FakeBridge).send(
        mkFrame('history.page', {
          request_id: req.request_id,
          thread_id: 'general',
          messages: [mine, stray],
          has_more: false,
        }) as never,
      )
      await p
      expect(JSON.stringify(c.store.getState().messages.general)).toContain('legit older row')
      expect(JSON.stringify(c.store.getState().messages.work ?? [])).not.toContain('another thread')
    })

    it('a page for our request id but another thread is dropped whole', async () => {
      const c = await start()
      const p = c.loadHistory('general', 5).catch((e: Error) => e)
      const req = await (bridge as FakeBridge).expectFrame('history.request', () => true, { direction: 'in' })
      // a page for our request id but another thread, from a relay that is not playing fair (the real relay hands the Mac's one
      // page to the asker and forgets the request, so the Mac's right page below could not follow a wrong one from the Mac)
      ;(relay as FakeRelay).sendToApps(
        mkFrame('history.page', {
          request_id: req.request_id,
          thread_id: 'work',
          messages: [msg('work', 'wrong thread page')],
          has_more: false,
        }) as never,
      )
      await sleep(t(300))
      expect(JSON.stringify(c.store.getState().messages.work ?? [])).not.toContain('wrong thread page')
      // the right page still completes the wait
      ;(bridge as FakeBridge).send(
        mkFrame('history.page', {
          request_id: req.request_id,
          thread_id: 'general',
          messages: [],
          has_more: false,
        }) as never,
      )
      expect(await p).toEqual({ hasMore: false })
    })
  })
})

// The real socket client against the testkit FakeRelay: the signed app.request, app.update in the store (live, replayed,
// persisted), and what a broken or unknown frame does.
describe('socket', () => {
  let relay: FakeRelay
  let client: SocketClient
  let storage: Storage

  const make = () =>
    createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    storage = createMemoryStorage()
    client = make()
  })
  afterEach(async () => {
    client.close()
    await bridge?.close()
    bridge = null
    await relay.stop()
  })

  async function online(pinned = true) {
    await client.ensureDevice()
    await client.start({ pinned })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  }
  /** The client's `sendAppRequest` (optional on the shared interface, always there on the socket client). */
  const sendApp = (frame: Record<string, unknown>) => {
    if (!client.sendAppRequest) throw new Error('sendAppRequest missing')
    return client.sendAppRequest(frame)
  }
  const appRequest = (over: Record<string, unknown> = {}) => ({
    type: 'app.request',
    thread_id: 'general',
    view_id: `av_${newUlid()}`,
    request_id: `ar_${newUlid()}`,
    method: 'tools/call',
    tool_name: 'read_note',
    arguments: { id: 'n1' },
    user_gesture: true,
    ...over,
  })
  const sentAppRequests = () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'app.request')
  const update = (view_id: string, state: string) =>
    mkFrame('app.update', { view_id, thread_id: 'general', state, reason: 'because' })

  /** The testkit relay routes app.request like AP2's: no bridge connected -> `app.response failed mac_offline`. The cases
   * below need the relay to hold a request, so a silent bridge (it never answers an app.request) is connected. */
  let bridge: FakeBridge | null = null
  async function relayAcceptsAppRequests() {
    bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey }).connect()
  }

  describe('sendAppRequest', () => {
    it('signs on the raw JSON and parses as app->relay; resolves when the relay acks it', async () => {
      await relayAcceptsAppRequests()
      await online()
      const key = await client.deviceKey()
      if (!key) throw new Error('no key')
      const sent = sendApp(appRequest())
      const outcome = await Promise.race([
        sent.then(() => 'resolved'),
        new Promise((r) => setTimeout(() => r('waiting'), t(200))),
      ])
      expect(outcome).toBe('waiting')
      await waitFor(() => sentAppRequests().length === 1, 2000, 'frame')
      const raw = sentAppRequests()[0]?.raw as Record<string, unknown>
      expect(raw).toMatchObject({ tool_name: 'read_note', user_gesture: true, device_id: key.deviceId })
      expect(await verifyOwnerFrame(raw, key.publicJwk)).toBe(true)
      await assertWebSentOnlyValidFrames(relay, { [key.deviceId]: key.publicJwk })
      relay.sendToApps(mkFrame('ack', { ref: raw.id }))
      await expect(sent).resolves.toBeUndefined()
    })

    it('an unpinned device sends nothing and rejects with device_not_pinned', async () => {
      await online(false)
      await expect(sendApp(appRequest())).rejects.toMatchObject({ code: 'device_not_pinned' })
      await new Promise((r) => setTimeout(r, t(80)))
      expect(sentAppRequests()).toHaveLength(0)
      expect(client.outboxSize()).toBe(0) // never queued: a stale request is refused by the Mac anyway
    })

    it('offline rejects with mac_offline and queues nothing', async () => {
      await client.ensureDevice()
      await expect(sendApp(appRequest())).rejects.toBeInstanceOf(TalosClientError)
      await expect(sendApp(appRequest())).rejects.toMatchObject({ code: 'mac_offline' })
      expect(client.outboxSize()).toBe(0)
    })

    it('an error{ref} from the relay rejects that request only', async () => {
      await relayAcceptsAppRequests()
      await online()
      const ra = `ar_${newUlid()}`
      const rb = `ar_${newUlid()}`
      const a = sendApp(appRequest({ request_id: ra })).then(
        () => 'ok',
        (e: TalosClientError) => e.code,
      )
      const b = sendApp(appRequest({ request_id: rb })).then(
        () => 'ok',
        (e: TalosClientError) => e.code,
      )
      await waitFor(() => sentAppRequests().length === 2, 2000, 'both frames')
      const idOf = (rid: string) => sentAppRequests().find((f) => f.raw.request_id === rid)?.raw.id as string
      relay.sendToApps(mkFrame('error', { ref: idOf(ra), code: 'rate_limited', message: 'slow down' }))
      expect(await a).toBe('rate_limited')
      expect(await Promise.race([b, new Promise((r) => setTimeout(() => r('pending'), t(150)))])).toBe('pending')
      relay.sendToApps(mkFrame('ack', { ref: idOf(rb) }))
      expect(await b).toBe('ok')
    })
  })

  describe('app.update and app rows', () => {
    it('app.update lands in the store; app.response reaches listeners and leaves the store alone', async () => {
      await online()
      const view = makeView()
      const seen: unknown[] = []
      client.onFrame('app.response', (f) => void seen.push(f))
      relay.sendToApps(update(view.view_id, 'superseded'))
      await waitFor(() => view.view_id in client.store.getState().appStates, 2000, 'update')
      expect(client.store.getState().appStates[view.view_id]).toEqual({ state: 'superseded', reason: 'because' })
      const before = client.store.getState()
      relay.sendToApps(
        mkFrame('app.response', {
          view_id: view.view_id,
          request_id: `ar_${newUlid()}`,
          state: 'done',
          result: { content: [] },
        }),
      )
      await waitFor(() => seen.length === 1, 2000, 'response')
      expect(client.store.getState().appStates).toBe(before.appStates)
    })

    it('survives a reload: the cached state is back before the socket is', async () => {
      await online()
      const view = makeView()
      relay.sendToApps(update(view.view_id, 'superseded'))
      await waitFor(() => view.view_id in client.store.getState().appStates, 2000, 'update')
      await new Promise((r) => setTimeout(r, t(400))) // the cache saves after 250 ms
      client.close()
      const again = make()
      try {
        await again.start({ pinned: true })
        expect(again.store.getState().appStates[view.view_id]?.state).toBe('superseded')
      } finally {
        again.close()
      }
      client = make()
    })

    it('an app row arrives with its view; one whose view is broken degrades to a row without it', async () => {
      await online()
      const view = makeView()
      const good = viewReply(view)
      relay.sendToApps(good as never)
      const broken = viewReply(view, { id: newId('m'), app: { ...view, csp: { connect_domains: ['*'] } } })
      relay.sendToApps(broken as never)
      await waitFor(() => (client.store.getState().messages.general ?? []).length >= 2, 2000, 'rows')
      const rows = client.store.getState().messages.general ?? []
      expect(rows.find((m) => m.id === good.message.id)?.app?.view_id).toBe(view.view_id)
      const b = rows.find((m) => m.id === broken.message.id)
      expect(b).toBeTruthy()
      expect(b?.app).toBeUndefined()
      expect(b?.kind).toBe('app')
    })
  })
})

// The socket TermClient (src/lib/socketTerm.ts) against the testkit's relay and a (fake) Mac: the open is signed by the device key and
// waits for the Mac's answer; the credit is unsigned; resume and close are signed; a Mac that is away is refused at once, and an
// error from the relay or the Mac rejects the open instead of leaving it waiting.
describe('socket term', () => {
  let relay: FakeRelay
  let bridge: FakeBridge | null
  let client: SocketClient

  async function start(withBridge = true) {
    relay = await new FakeRelay().start()
    bridge = withBridge
      ? await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey, features: ['term-view/1'] }).connect()
      : null
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    if (withBridge) await waitFor(() => client.store.getState().presence.bridge_online, 4000, 'bridge online')
  }
  afterEach(async () => {
    client.close()
    await bridge?.close()
    await relay.stop()
  })
  const tid = () => `tm_${newUlid()}`

  describe('opening and the answer', () => {
    beforeEach(() => start())

    it('sends one signed open (verifies under the device key), and resolves when the Mac says term.opened', async () => {
      const key = await client.deviceKey()
      const id = tid()
      const p = client.term?.open({ termId: id, target: 'main', cols: 80, rows: 24 })
      const req = await bridge?.expectFrame('term.open', () => true, { direction: 'in' })
      expect(req).toMatchObject({ term_id: id, tier: 'view', target: 'main', device_id: key?.deviceId })
      expect(await verifyOwnerFrame(req as never, key?.publicJwk as never)).toBe(true)
      bridge?.send(
        mkFrame('term.opened', { term_id: id, tier: 'view', cols: 100, rows: 30, idle_s: 600, max_s: 3600 }) as never,
      )
      await p
    })

    it("the Mac's term.closed answers an open too (it could not show that pane)", async () => {
      const id = tid()
      const p = client.term?.open({ termId: id, target: 'gone', cols: 80, rows: 24 })
      await bridge?.expectFrame('term.open', () => true, { direction: 'in' })
      bridge?.send(mkFrame('term.closed', { term_id: id, why: 'no_pane' }) as never)
      await p
    })

    it("an error the Mac sends for the open rejects it at once with the Mac's words", async () => {
      const id = tid()
      const p = client.term?.open({ termId: id, target: 'main', cols: 80, rows: 24 }).catch((e: Error) => e)
      const req = await bridge?.expectFrame('term.open', () => true, { direction: 'in' })
      bridge?.send(mkFrame('error', { ref: req?.id, code: 'stale', message: 'This device clock is off.' }) as never)
      const r = await p
      expect(r).toBeInstanceOf(TalosClientError)
      expect((r as TalosClientError).code).toBe('stale')
    })

    it('the credit is unsigned (a strict frame with no device or signature), and resume and close are signed', async () => {
      const key = await client.deviceKey()
      const id = tid()
      const opened = client.term?.open({ termId: id, target: 'main', cols: 80, rows: 24 })
      await bridge?.expectFrame('term.open', () => true, { direction: 'in' })
      bridge?.send(
        mkFrame('term.opened', { term_id: id, tier: 'view', cols: 80, rows: 24, idle_s: 600, max_s: 3600 }) as never,
      )
      await opened
      client.term?.ack(id, 4096)
      const ack = await bridge?.expectFrame('term.ack', () => true, { direction: 'in' })
      expect(ack).toMatchObject({ term_id: id, upto: 4096 })
      expect(ack).not.toHaveProperty('osig')
      expect(ack).not.toHaveProperty('device_id')
      // one at a time: each is signed first, so two started together can reach the relay in either order, and a close that lands first
      // ends the view before the resume (which the relay then drops)
      void client.term?.resume(id, 123).catch(() => {})
      const resume = await bridge?.expectFrame('term.resume', () => true, { direction: 'in' })
      void client.term?.close(id).catch(() => {})
      const close = await bridge?.expectFrame('term.close', () => true, { direction: 'in' })
      expect(resume).toMatchObject({ term_id: id, from: 123 })
      for (const f of [resume, close]) expect(await verifyOwnerFrame(f as never, key?.publicJwk as never)).toBe(true)
    })

    it('output frames for the view reach onFrame listeners, and nothing is kept in the store', async () => {
      const id = tid()
      const got: string[] = []
      client.onFrame('term.out', (f) => void got.push(f.term_id))
      const p = client.term?.open({ termId: id, target: 'main', cols: 80, rows: 24 })
      await bridge?.expectFrame('term.open', () => true, { direction: 'in' })
      bridge?.send(
        mkFrame('term.opened', { term_id: id, tier: 'view', cols: 80, rows: 24, idle_s: 600, max_s: 3600 }) as never,
      )
      await p
      const before = client.store.getState().lastSeq
      bridge?.send(mkFrame('term.out', { term_id: id, at: 0, bytes_b64: 'aGk' }) as never)
      await waitFor(() => got.length === 1, 3000, 'the output')
      expect(client.store.getState().lastSeq).toBe(before)
    })
  })

  describe('a shell: no target, and a signed resize', () => {
    beforeEach(() => start())

    it('the open carries tier shell and NO target field, signed; a resize is signed and carries the size', async () => {
      const key = await client.deviceKey()
      const id = tid()
      const opened = client.term?.open({ termId: id, cols: 80, rows: 24, tier: 'shell' })
      const req = await bridge?.expectFrame('term.open', () => true, { direction: 'in' })
      expect(req).toMatchObject({ term_id: id, tier: 'shell', cols: 80, rows: 24 })
      expect(req).not.toHaveProperty('target')
      expect(await verifyOwnerFrame(req as never, key?.publicJwk as never)).toBe(true)
      bridge?.send(
        mkFrame('term.opened', { term_id: id, tier: 'shell', cols: 80, rows: 24, idle_s: 600, max_s: 3600 }) as never,
      )
      await opened
      void client.term?.resize(id, 100, 30).catch(() => {})
      const rs = await bridge?.expectFrame('term.resize', () => true, { direction: 'in' })
      expect(rs).toMatchObject({ term_id: id, cols: 100, rows: 30, device_id: key?.deviceId })
      expect(await verifyOwnerFrame(rs as never, key?.publicJwk as never)).toBe(true)
    })

    it('a view open still carries its target', async () => {
      const id = tid()
      void client.term?.open({ termId: id, target: 'main', cols: 80, rows: 24 }).catch(() => {})
      const req = await bridge?.expectFrame('term.open', () => true, { direction: 'in' })
      expect(req).toMatchObject({ tier: 'view', target: 'main' })
    })
  })

  describe('with the Mac away', () => {
    beforeEach(() => start(false))

    it('an open is refused at once with mac_offline and waits for nothing', async () => {
      const r = await client.term?.open({ termId: tid(), target: 'main', cols: 80, rows: 24 }).catch((e: Error) => e)
      expect(r).toBeInstanceOf(TalosClientError)
      expect((r as TalosClientError).code).toBe('mac_offline')
    })
  })

  describe('typing frames and the real pending map', () => {
    beforeEach(() => start())

    /** Sends one input and returns what the Mac got, the codes `refused` was called with, and the handle. */
    async function sendOne(existing?: string) {
      const id = existing ?? tid()
      if (!existing) {
        const opened = client.term?.open({ termId: id, target: 'main', cols: 80, rows: 24, tier: 'type' })
        await bridge?.expectFrame('term.open', (f) => (f as { term_id: string }).term_id === id, { direction: 'in' })
        bridge?.send(
          mkFrame('term.opened', { term_id: id, tier: 'type', cols: 80, rows: 24, idle_s: 600, max_s: 3600 }) as never,
        )
        await opened
      }
      const codes: string[] = []
      const handle = await client.term?.input(id, 1, new TextEncoder().encode('ls'), {
        refused: (code) => void codes.push(code),
      })
      const frame = await bridge?.expectFrame('term.input', (f) => (f as { term_id: string }).term_id === id, {
        direction: 'in',
      })
      return { id, codes, handle, frame: frame as { id: string } }
    }

    it('an error naming the frame calls refused with its code (a real error{ref}, whatever the code)', async () => {
      for (const code of ['rate_limited', 'bad_frame']) {
        const { codes, frame } = await sendOne()
        bridge?.send(mkFrame('error', { ref: frame.id, code, message: 'no' }) as never)
        await waitFor(() => codes.length === 1, 3000, `refused for ${code}`)
        expect(codes).toEqual([code])
      }
    })

    it('the socket closing is NOT a refusal: refused is never called (the page learns of a drop from the connection, not from here)', async () => {
      const { codes } = await sendOne()
      relay.dropApps()
      await waitFor(() => client.store.getState().connection !== 'online', 4000, 'the drop')
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'the reconnect')
      expect(codes).toEqual([])
    })

    it("an ack's done() forgets the frame: a later error naming it (or the 5 s timer) calls nothing", async () => {
      const first = await sendOne()
      const { codes, handle, frame } = first
      handle?.done()
      bridge?.send(mkFrame('error', { ref: frame.id, code: 'bad_frame', message: 'late' }) as never)
      // a barrier: a second, unrelated frame's error is delivered after the first one, so the first has been handled
      const second = await sendOne()
      bridge?.send(mkFrame('error', { ref: second.frame.id, code: 'bad_frame', message: 'x' }) as never)
      await waitFor(() => second.codes.length === 1, 3000, 'the barrier error')
      expect(codes).toEqual([])
    })
  })
})
