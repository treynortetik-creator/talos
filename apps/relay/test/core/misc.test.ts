// Remaining WP1 behaviour: catch-up summary, owner-frame forwarding, fan-out of bridge frames, keep-alive, logs.
import { newId } from '@talos-app/protocol'
import { waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: 30_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

/** The row enrollment writes: the hub passes an ok pin on only for a device it knows (test-auth writes none). */
const addDevice = (r: TestRelay, id: string) =>
  r.runtime.store.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 0, 0, ?)',
    )
    .run(id, 'phone', '{}', 'b', Date.now())

describe('bridge frames reach the apps', () => {
  it('transcript, receipt, status, inbox.update, thread.archive and device.pinned are fanned out; receipts and transcripts stick to history', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
    addDevice(relay, app.device.deviceId)
    const sent = await app.sendMessage('general', 'hello')
    await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
    bridge.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'delivered' })
    await app.expectFrame('receipt', (f) => f.state === 'delivered')
    bridge.send({ type: 'transcript', message_id: sent.client_msg_id, text: 'hello', engine: 'test', status: 'done' })
    await app.expectFrame('transcript', (f) => f.text === 'hello')
    bridge.send({ type: 'status', thread_id: 'general', state: 'working', since: new Date().toISOString() })
    await app.expectFrame('status', (f) => f.state === 'working')
    bridge.send({ type: 'inbox.update', event_id: newId('e'), state: 'done' })
    await app.expectFrame('inbox.update')
    bridge.send({ type: 'thread.archive', thread_id: 'general' })
    await app.expectFrame('thread.archive')
    bridge.send({ type: 'device.pinned', device_id: app.device.deviceId, ok: true })
    await app.expectFrame('device.pinned', (f) => f.ok)
    app.send({ type: 'history.request', request_id: 'h', thread_id: 'general', limit: 10 })
    const page = await app.expectFrame('history.page')
    const mine = page.messages.find((m) => m.id === sent.client_msg_id)
    expect(mine?.receipt).toBe('delivered')
    expect(mine?.transcript?.text).toBe('hello')
  })

  it('device.pinned ok raises a "New device pinned" push when nobody is looking', async () => {
    relay = await startTestRelay()
    relay.runtime.store.putSub({
      endpoint: 'https://push.example.com/send/ENDPOINTMARK',
      keys: { p256dh: 'P256MARK', auth: 'AUTHMARK' },
    })
    const k = kit(relay)
    const bridge = await k.bridge().connect()
    addDevice(relay, 'd_aaaaaaaaaaaaaaaaaaaa')
    bridge.send({ type: 'device.pinned', device_id: 'd_aaaaaaaaaaaaaaaaaaaa', ok: true })
    await waitFor(() => (relay?.transport.sent.length ?? 0) === 1, 3000, 'push')
    expect(relay.transport.sent[0]?.payload.notification.body).toBe('New device pinned')
  })

  it('a paired device that signed in again raises the sign-in push, not "New device pinned"', async () => {
    relay = await startTestRelay()
    relay.runtime.store.putSub({
      endpoint: 'https://push.example.com/send/ENDPOINTMARK',
      keys: { p256dh: 'P256MARK', auth: 'AUTHMARK' },
    })
    const bridge = await kit(relay).bridge().connect()
    // a device the relay does not know, or revoked, raises nothing, `again` or not
    bridge.send({ type: 'device.pinned', device_id: 'd_bbbbbbbbbbbbbbbbbbbb', ok: true, again: true })
    addDevice(relay, 'd_cccccccccccccccccccc')
    relay.runtime.store.db.exec("update auth_devices set revoked = 1 where id = 'd_cccccccccccccccccccc'")
    bridge.send({ type: 'device.pinned', device_id: 'd_cccccccccccccccccccc', ok: true, again: true })
    bridge.send({ type: 'ping', nonce: 'refused' })
    await bridge.expectFrame('pong', (f) => f.nonce === 'refused', { direction: 'in' })
    expect(relay.transport.sent).toEqual([])
    addDevice(relay, 'd_aaaaaaaaaaaaaaaaaaaa')
    bridge.send({ type: 'device.pinned', device_id: 'd_aaaaaaaaaaaaaaaaaaaa', ok: true, again: true })
    await waitFor(() => (relay?.transport.sent.length ?? 0) === 1, 3000, 'push')
    expect(relay.transport.sent[0]?.payload.notification.body).toBe('New sign-in to Talos')
  })
})

describe('logs', () => {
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
