// gate-reads: apps/relay/src/core/hub-bridge-frames.ts apps/relay/src/session/index.ts apps/relay/src/core/hub-app-frames.ts
// Frames the relay hands on to the right socket and keeps nothing of.

import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import {
  BUG_WEBHOOK_URL_RULE,
  HEARTBEAT_FEATURE,
  REPLY_PARTIAL_FEATURE,
  SESSION_LISTS_HELD_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
} from '@talos-app/protocol'
import { FakeApp, FakeBridge, t } from '@talos-app/testkit'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocket } from 'ws'
import { servePhone } from '../../src/own-phone.ts'
import { buildApp } from '../../src/routes.ts'
import { pinTestDevice } from '../helpers/test-auth.ts'
import { startRealRelay } from '../review/real-relay.ts'
import { startTestRelay } from './harness.ts'
import { handled, kit, silentBridge } from './helpers.ts'
import { frame, ofType, START_ISO, startReplay, uid } from './hub-harness.ts'

const startHub = async () => {
  const r = await startReplay()
  onTestFinished(() => r.stop())
  return r
}
const client = { version: '1', standalone: true, platform: 'test', features: [SESSION_THREAD_COMMANDS_FEATURE] }
const inventory = { commands: [], models: [], efforts: [], mcp_servers: [], plugins: [], at: START_ISO }

describe('heartbeat frames', () => {
  const fx = (n: string) =>
    JSON.parse(
      readFileSync(new URL(`../../../../packages/testkit/fixtures/heartbeat-frames/${n}`, import.meta.url), 'utf8'),
    )
  const CONFIG = fx('config.json').config as Record<string, unknown>

  const rid = (f: object) => (f as { request_id: string }).request_id
  it(
    'a different device cannot take a request over while the owner is connected',
    async () => {
      const relay = await startTestRelay()
      onTestFinished(() => relay.stop())
      const k = kit(relay)
      const app = await k.connectedApp()
      const bridge = await silentBridge(relay, relay.bridgeKey, 0, [HEARTBEAT_FEATURE])
      const other = await k.connectedApp() // a different device key
      const f = await app.testHeartbeat(CONFIG)
      await bridge.reaches('heartbeat.test', f.id, 1)
      const thief = await other.testHeartbeat(CONFIG, { requestId: rid(f) })
      const e = await other.expectFrame('error', (x) => x.ref === thief.id, { direction: 'in', timeoutMs: 2000 })
      expect(e.code).toBe('bad_frame')
      bridge.send({ type: 'heartbeat.test_result', request_id: rid(f), result: fx('01-test-pass.json').result })
      await app.expectFrame('heartbeat.test_result', (x) => x.request_id === rid(f), { direction: 'in' })
      await handled(other)
      expect(other.rec.of('heartbeat.test_result', 'in')).toHaveLength(0)
      await bridge.sync()
      expect(bridge.count('heartbeat.test')).toBe(1)
    },
    t(60_000),
  )
})

describe('bug webhook setting', () => {
  // Where bug reports are sent (`bug_webhook_url`) is the owner's setting in the app's Settings: a signed tap (no passkey since 2026-11-14); an address the webhook would never
  // call is refused before it reaches the Mac; and the address never comes back to a device, which sees only its host. Real relay, real signed owner frames.
  vi.setConfig({ testTimeout: t(20_000) })

  async function rig() {
    const r = await startRealRelay()
    onTestFinished(() => r.stop())
    const o = await r.owner()
    const app = r.app(o)
    await app.connect()
    const mac = { relayWs: r.wsBase, key: r.bridgeKey, verifyOwner: false, consume: 'manual' } as const
    const bridge = await new FakeBridge(mac).connect()
    const cfg = { ...(app.rec.of('ready', 'in')[0]?.agent_config as object) } as Record<string, unknown>
    return { rel: r, o, app, bridge, cfg }
  }
  const URL_OK = 'https://hooks.example.com/services/T000/B000/secret-token-part'

  it('a field the app may not change, or an address that is no web address, is refused and never reaches the Mac', async () => {
    const { app, bridge } = await rig()
    const f = await app.sendConfigPatch(0, { relay_url: 'https://evil.example.com' })
    expect((await app.expectFrame('error', (e) => e.ref === f.id)).code).toBe('config_field_forbidden')
    expect(bridge.rec.of('config.patch', 'in')).toHaveLength(0)
    const bad = await app.sendConfigPatch(0, { bug_webhook_url: 'ftp://hooks.example.com/x' })
    expect((await app.expectFrame('error', (e) => e.ref === bad.id)).message).toBe(BUG_WEBHOOK_URL_RULE)
    expect(bridge.rec.of('config.patch', 'in')).toHaveLength(0)
  })

  it('a good address goes to the Mac; the address never comes back to a device, only its host', async () => {
    const { rel, o, app, bridge, cfg } = await rig()
    const f = await app.sendConfigPatch(0, { bug_webhook_url: URL_OK })
    await bridge.expectFrame('config.patch', (x) => x.id === f.id, { direction: 'in' })
    // the Mac saves it and syncs back: the app gets the host, never the address (whose path is the token)
    bridge.send({ type: 'config.sync', config: { ...cfg, rev: 2, bug_webhook_url: URL_OK }, rev: 2 })
    const sync = await app.expectFrame('config.sync', (x) => x.rev === 2)
    expect(sync.config.bug_webhook_host).toBe('hooks.example.com')
    // (the app's own outgoing patch has it, of course: only what comes IN is the question)
    expect(JSON.stringify(app.rec.frames.filter((x) => x.direction === 'in').map((x) => x.raw))).not.toContain(
      'secret-token-part',
    )
    // catch-up never replays the patch that carried it, to this device or another (the review of 2026-11-11 found it did)
    const other = rel.app(await rel.owner())
    await other.connect()
    for (const dev of [app, other]) {
      dev.send({ type: 'catchup.request', since_seq: 0 })
      const batch = await dev.expectFrame('catchup.batch', undefined, { direction: 'in', since: dev.rec.length - 1 })
      expect(JSON.stringify(batch)).not.toContain('secret-token-part')
    }
    // and a reconnecting device's `ready` says the same
    const again = rel.app(o)
    await again.connect()
    const ready = again.rec.of('ready', 'in')[0]
    expect(ready?.agent_config?.bug_webhook_host).toBe('hooks.example.com')
    expect(JSON.stringify(ready)).not.toContain('secret-token-part')
  })
})

it('compresses phone history and visible reply previews in order', async () => {
  const relay = await startTestRelay()
  onTestFinished(() => relay.stop())
  const name = 'mac.home.ts.net'
  const { http, wss } = servePhone(buildApp(relay.relay.services), name, () => true, 10000)
  onTestFinished(() => {
    for (const client of wss.clients) client.terminate()
    wss.close()
    http.close()
  })
  await once(http, 'listening')
  const relayWs = `ws://127.0.0.1:${(http.address() as { port: number }).port}`
  const headers = { ...relay.appHeaders, Host: `${name}:8444` }
  const plain = new WebSocket(`${relayWs}/ws`, { headers, perMessageDeflate: false })
  await once(plain, 'open')
  plain.close()
  expect(plain.extensions).toBe('')
  const features = [REPLY_PARTIAL_FEATURE]
  const app = new FakeApp({ relayWs, headers, features })
  await app.connect()
  expect(app.ws?.extensions).toBe('permessage-deflate')
  const k = kit(relay)
  const without = await k.connectedApp()
  const hidden = await k.connectedApp({ visible: false, features })
  const pinnedDevices = { [app.device.deviceId]: app.device.publicJwk }
  const bridge = await k.bridge({ pinnedDevices, autoReply: false }).connect()
  const text = 'writing '.repeat(1500)
  bridge.reply('general', text)
  const { message } = await app.expectFrame('reply')
  const req = await app.buildHistoryRequest('general', { around_id: message.id })
  app.send(req)
  const { request_id } = await bridge.expectFrame('history.request', (f) => f.id === req.id)
  const socket = (app.ws as unknown as { _socket: { bytesRead: number } })._socket
  const before = socket.bytesRead
  const thread_id = 'general'
  const page = bridge.send({ type: 'history.page', request_id, thread_id, messages: [message], has_more: false })
  const partial = { type: 'reply.partial', thread_id, key: 'toolu_01', state: 'writing' }
  const small = bridge.send({ ...partial, text: 'w', pieces: true })
  bridge.send({ ...partial, text: 'x', onto: small.id }) // this app does not add pieces: it never gets one
  const large = bridge.send({ ...partial, text })
  const gone = bridge.send({ ...partial, state: 'gone', text: '' })
  await app.expectFrame('reply.partial', (f) => f.state === 'gone')
  await hidden.expectFrame('reply.partial', (f) => f.state === 'gone')
  expect(app.rec.frames.slice(-4).map((f) => f.raw)).toEqual([page, small, large, gone])
  expect(socket.bytesRead - before).toBeLessThan(text.length)
  expect(hidden.rec.of('reply.partial')).toEqual([gone])
  await bridge.expectFrame('reply.open', undefined, { direction: 'in' })
  for (const _ of ['opens it', 'asks for the whole text'])
    app.send({ type: 'visibility', state: 'visible', open: ['general'] })
  await bridge.expectFrame('reply.open', undefined, { direction: 'in', since: bridge.rec.length })
  bridge.reply('general', 'done')
  await without.expectFrame('reply', (f) => f.message.text === 'done')
  expect(without.rec.of('reply.partial')).toEqual([])
})

it('replays tools and supported thread commands only after pairing and only while the Mac is here', async () => {
  const r = await startHub()
  const bridge = await r.bridge('mac')
  const types = (to: string) =>
    r.log.flatMap((e) => (e.to === to && 'frame' in e ? [(e.frame as { type: string }).type] : []))
  await r.hello(r.app('older'))
  await r.hello(r.app('live'), { client })
  await r.bridgeSend(bridge, frame('session.thread_inventory', { thread_id: 'general', inventory }))
  const tools = frame('session.mcp_servers', { servers: [{ name: 'notes', status: 'connected' }], at: START_ISO })
  await r.bridgeSend(bridge, tools)
  expect(types('older')).toEqual(['ready', 'session.mcp_servers'])
  expect(types('live')).toEqual(['ready', 'session.thread_inventory', 'session.mcp_servers'])
  await r.hello(r.app('new'), { client })
  const replay = ['ready', 'session.mcp_servers', 'session.thread_inventory']
  expect(types('new')).toEqual(replay)
  expect(r.log).toContainEqual({ to: 'new', frame: tools })
  await r.hello(r.app('waiting', { pinned: false }), { client })
  expect(types('waiting')).toEqual(['ready'])
  pinTestDevice(r.device.deviceId)
  r.relay.runtime.hub.revalidateApps()
  expect(types('waiting')).toEqual(['ready', ...replay])
  bridge.at.onClose()
  await r.hello(r.app('after'), { client })
  expect(types('after')).toEqual(['ready'])
})

it('a list the Mac says is the same is renewed, sent to an app that holds none, and to one that holds lists only now and then', async () => {
  const r = await startHub()
  const bridge = await r.bridge('mac')
  await r.hello(r.app('live'), { client })
  await r.hello(r.app('held'), { client: { ...client, features: [...client.features, SESSION_LISTS_HELD_FEATURE] } })
  const list = frame('session.thread_inventory', { thread_id: 'general', inventory })
  const main = frame('session.inventory', { inventory })
  for (const f of [list, main]) await r.bridgeSend(bridge, f)
  r.clock.advance(100_000)
  const [gone, other] = [uid(), uid()]
  await r.bridgeSend(bridge, frame('session.inventory_same', { threads: [list.id, gone] }))
  for (const id of [main.id, other]) await r.bridgeSend(bridge, frame('session.inventory_same', { main: id }))
  expect(ofType(r, 'mac', 'replay.request').map((f) => f.ids)).toEqual([[gone], [other]])
  expect(ofType(r, 'live', 'session.inventory')).toEqual([main]) // Main's list is never sent again for nothing
  r.clock.advance(100_000)
  await r.hello(r.app('later'), { client })
  await r.bridgeSend(bridge, frame('session.inventory_same', { threads: [list.id] }))
  expect(['live', 'held', 'later'].map((a) => ofType(r, a, list.type).length)).toEqual([3, 2, 2])
})

it('sends the thread lists packed and after the missed messages, also when those cannot be read', async () => {
  const r = await startHub()
  const bridge = await r.bridge('mac')
  const message = { thread_id: 'general', author: 'agent', kind: 'text', text: 'hi', created_at: START_ISO }
  for (const id of [uid('m_'), uid('m_')]) await r.bridgeSend(bridge, frame('reply', { message: { id, ...message } }))
  await r.bridgeSend(bridge, frame('session.thread_inventory', { thread_id: 'general', inventory }))
  const back = async (name: string) => {
    const app = r.app(name)
    const send = vi.spyOn(app.conn, 'send')
    await r.hello(app, { client, last_seq: 1 })
    return send.mock.calls.map(([text, packed]) => [JSON.parse(text).type, packed ?? false])
  }
  const list = ['session.thread_inventory', true]
  expect((await back('back')).slice(0, 3)).toEqual([['ready', true], ['catchup.batch', true], list])
  vi.spyOn(r.relay.runtime.store, 'appEventsAfter').mockImplementation(() => {
    throw new Error('disk')
  })
  expect((await back('broken')).slice(0, 3)).toEqual([['ready', true], list, ['error', false]])
})

it('packs the Memory graph and the Schedules list, never an answer with a sign-in link', async () => {
  const r = await startHub()
  const bridge = await r.bridge('mac')
  const app = r.app('app')
  await r.hello(app)
  const send = vi.spyOn(app.conn, 'send')
  const ask = async (type: string, asked: object, answer: string, fields: object) => {
    const request_id = uid()
    await r.appSend(app, await r.signed(frame(type, { request_id, ...asked })))
    await r.bridgeSend(bridge, frame(answer, { request_id, ...fields }))
    return send.mock.calls.find(([text]) => JSON.parse(text).type === answer)?.[1]
  }
  const graph = { roots: [], nodes: [], edges: [], total_nodes: 0, truncated: false }
  expect(await ask('memory.graph', {}, 'memory.graph_result', graph)).toBe(true)
  expect(await ask('schedules.list', {}, 'schedules.snapshot', { snapshot: { protocol: 1 } })).toBe(true)
  const signin = { agent: 'codex', phase: 'waiting', url: 'https://example.com/', code: 'AB-12' }
  expect(await ask('agent.signin', { agent: 'codex', op: 'start' }, 'agent.signin_result', signin)).toBe(false)
})
