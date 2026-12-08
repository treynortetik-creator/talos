// O11 #887: the real server (src/server.ts) on a new install with no relay and no bridge key stays up as a local-only bridge,
// serves its tools, opens no relay socket, and takes a relay later with nothing reinstalled.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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
  const claude = server(home)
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
