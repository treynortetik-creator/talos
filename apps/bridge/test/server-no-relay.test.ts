// O11 #887: the real server (src/server.ts) on a new install with no relay and no bridge key stays up as a local-only bridge,
// serves its tools, opens no relay socket, and takes a relay later with nothing reinstalled.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createDeviceKey, newId, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { FakeClaude, FakeRelay, t, waitFor } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { stopRelay, tempHome } from './helpers.ts'

setDefaultTimeout(t(40_000))
const BRIDGE_DIR = resolve(import.meta.dir, '..')
const quietIo = { out: () => {}, err: () => {}, prompt: async () => 'n', sleep: async () => {}, now: () => Date.now() }

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const f of stops.splice(0)) await f()
})

function server(home: string, env: Record<string, string> = {}) {
  const claude = new FakeClaude({
    command: 'bun',
    args: ['run', join(BRIDGE_DIR, 'src', 'server.ts')],
    cwd: BRIDGE_DIR,
    autoReply: false,
    env: { TALOS_APP_HOME: home, TALOS_APP_BRIDGE: '1', TALOS_APP_POLL_MS: '300', ...env },
  })
  stops.push(() => claude.stop().catch(() => {}))
  return claude
}

test('no relay URL and no key: the live bridge stays up, lists and calls its tools, and opens no relay socket', async () => {
  const home = tempHome('talos-norelay-')
  mkdirSync(home, { recursive: true })
  expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: home })).toBe(0)
  expect(existsSync(join(home, 'bridge.key'))).toBe(false)
  const claude = server(home, { TALOS_APP_HISTORY_DAYS: '30' })
  await claude.start()
  const tools = await claude.listTools()
  expect(tools.map((x) => x.name)).toContain('list_threads')
  const listed = await claude.callTool('list_threads')
  expect(JSON.stringify(listed)).toContain('general')
  // live (it owns bridge.pid and writes status.json), and local-only: no relay was ever connected, no key was made
  expect(existsSync(join(home, 'bridge.pid'))).toBe(true)
  await waitFor(() => existsSync(join(home, 'status.json')))
  const status = JSON.parse(readFileSync(join(home, 'status.json'), 'utf8')) as { relay: { connected: boolean } }
  expect(status.relay.connected).toBe(false)
  expect(existsSync(join(home, 'bridge.key'))).toBe(false)
  expect(readFileSync(join(home, 'bridge.log'), 'utf8')).toContain('no relay configured')
  await waitFor(() => readFileSync(join(home, 'config.json'), 'utf8').includes('"chat_keep_days": 30')) // old chats are pruned here too
})

test('a relay added afterwards (init --relay-url) makes one key, keeps the settings, and the same install connects', async () => {
  const home = tempHome('talos-norelay-')
  mkdirSync(home, { recursive: true })
  expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: home })).toBe(0)
  const before = readFileSync(join(home, 'config.json'), 'utf8')
  const first = server(home)
  await first.start()
  await first.callTool('list_threads')
  await first.stop()
  // what Join does: the relay is named on this install (no reinstall), then Main's bridge is restarted
  const relay = await new FakeRelay({ bridgeAuth: 'off' }).start()
  stops.push(() => stopRelay(relay))
  expect(await runCli(['init', '--relay-url', relay.httpUrl], quietIo, { TALOS_APP_HOME: home })).toBe(0)
  expect(existsSync(join(home, 'bridge.key'))).toBe(true)
  expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe(before)
  writeFileSync(join(home, 'bridge.log'), '')
  const second = server(home)
  await second.start()
  await relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: t(15_000) })
  expect(relay.bridgeConnected).toBe(true)
})

test('the owner sends a signed first message on the private Mac socket and reads Main’s reply', async () => {
  const home = tempHome('lc-')
  expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: home })).toBe(0)
  const main = server(home)
  await main.start()
  await main.listTools()
  const socket = join(home, 'run/chat.sock')
  expect(statSync(socket).mode & 0o777).toBe(0o600)
  expect((await fetch('http://localhost/history', { unix: socket })).status).toBe(403)
  const token = readFileSync(join(home, 'run/chat-token'), 'utf8')
  expect(statSync(join(home, 'run/chat-token')).mode & 0o777).toBe(0o600)
  const request = (path: string, body?: unknown) =>
    fetch(`http://localhost${path}`, {
      unix: socket,
      headers: { authorization: `Bearer ${token}` },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  expect(await (await request('/')).text()).toContain('Message Talos')
  const key = await createDeviceKey()
  const frame = await signOwnerFrame(
    {
      v: 1,
      id: newUlid(),
      type: 'message',
      ts: new Date().toISOString(),
      device_id: key.deviceId,
      thread_id: 'general',
      attachments: [],
      client_msg_id: newId('m'),
      text: 'Hello from this Mac',
    },
    key.privateKey,
  )
  expect((await request('/message', frame)).status).toBe(403)
  writeFileSync(
    join(home, 'run/chat-device.json'),
    JSON.stringify({ version: 1, devices: [{ id: key.deviceId, name: 'Mac app', pubkey_jwk: key.publicJwk }] }),
    { mode: 0o600 },
  )
  expect((await request('/message', { ...frame, text: 'changed' })).status).toBe(403)
  expect((await request('/message', { ...frame, relay: { seq: 9, received_at: frame.ts } })).status).toBe(400)

  const stale = await signOwnerFrame({ ...frame, ts: '2000-01-01T00:00:00.000Z' }, key.privateKey)
  expect((await request('/message', stale)).status).toBe(403)
  expect((await request('/message', { ...frame, thread_id: 'inbox' })).status).toBe(400)
  expect((await request('/message', { ...frame, intent: 'run' })).status).toBe(400)
  expect(main.notifications.some((n) => n.content.includes(frame.text))).toBe(false)
  expect((await request('/message', { type: 'card.resolve' })).status).toBe(400)
  expect((await request('/unknown')).status).toBe(404)
  expect((await Promise.all([request('/message', frame), request('/message', frame)])).map((r) => r.status)).toEqual([
    204, 204,
  ])
  await waitFor(() => main.notifications.some((n) => n.content.includes(frame.text)))
  expect(main.notifications.filter((n) => n.content.includes(frame.text))).toHaveLength(1)
  await main.callTool('reply', { thread_id: 'general', text: 'Hello back' })
  expect(await (await request('/history')).text()).toContain('Hello back')
  expect(existsSync(join(home, 'bridge.key'))).toBe(false)
})

test('an occupied chat path is preserved and Main still starts', async () => {
  const home = tempHome('lc-')
  expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: home })).toBe(0)
  mkdirSync(join(home, 'run'), { recursive: true })
  const socket = join(home, 'run/chat.sock')
  writeFileSync(socket, 'keep')
  const main = server(home)
  await main.start()
  expect(JSON.stringify(await main.callTool('list_threads'))).toContain('general')
  expect(readFileSync(socket, 'utf8')).toBe('keep')
  expect(existsSync(join(home, 'run/chat-token'))).toBe(false)
})

test('a new bridge recovers the dead listener left by a killed process and rotates its token', async () => {
  const home = tempHome('lc-')
  expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: home })).toBe(0)
  mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 })
  const socket = join(home, 'run/chat.sock')
  const tokenFile = join(home, 'run/chat-token')
  writeFileSync(tokenFile, 'old', { mode: 0o600 })
  Bun.spawnSync([
    process.execPath,
    '-e',
    "Bun.serve({unix:process.argv[1],fetch:()=>new Response()});process.kill(process.pid,'SIGKILL')",
    socket,
  ])
  expect(statSync(socket).isSocket()).toBe(true)
  const main = server(home)
  await main.start()
  await main.listTools()
  await waitFor(() => readFileSync(tokenFile, 'utf8') !== 'old')
  expect(
    (await fetch('http://localhost/history', { unix: socket, headers: { authorization: 'Bearer old' } })).status,
  ).toBe(403)
  const token = readFileSync(tokenFile, 'utf8')
  expect(
    (await fetch('http://localhost/history', { unix: socket, headers: { authorization: 'Bearer ' + token } })).status,
  ).toBe(200)
})

test('a live listener at the chat path keeps its socket and its credential', async () => {
  const home = tempHome('lc-')
  expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: home })).toBe(0)
  mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 })
  const socket = join(home, 'run/chat.sock')
  const token = join(home, 'run/chat-token')
  writeFileSync(token, 'previous', { mode: 0o600 })
  const live = Bun.serve({ unix: socket, fetch: () => new Response('original listener') })
  try {
    const main = server(home)
    await main.start()
    expect(JSON.stringify(await main.callTool('list_threads'))).toContain('general')
    expect(await (await fetch('http://localhost/', { unix: socket })).text()).toBe('original listener')
    expect(readFileSync(token, 'utf8')).toBe('previous')
  } finally {
    await live.stop(true)
  }
})
