import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { t, waitFor } from '@talos-app/testkit'
import { paths } from '../../src/config.ts'
import type { BridgeContext } from '../../src/context.ts'
import { newStoredKey, writeKeyFile } from '../../src/keys.ts'
import { mcpEntry } from '../../src/mcp-config.ts'
import { releaseLock, takeLock } from '../../src/supervisor/lock.ts'
import { MainBridge } from '../../src/supervisor/main-bridge.ts'
import { readBridgePid } from '../../src/supervisor/takeover.ts'
import { bridgeNotices, supervisorNotices } from '../../src/supervisor/wake-notices.ts'
import { startHarness } from '../helpers.ts'

async function hosted() {
  const phone = await startHarness({ startBridge: false })
  const { home } = phone
  const entry = mcpEntry(join(import.meta.dir, '../..'), home, home)
  const env = { HOME: home, PATH: process.env.PATH, TALOS_APP_BRIDGE: '1', TALOS_APP_MAIN_RUNTIME: 'sdk' }
  const options = (): Options => ({ cwd: home, env, mcpServers: { 'talos-app': entry } })
  writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\n`)
  expect(takeLock(home)).toBe(true)
  const stop = () => Promise.resolve(releaseLock(home)).then(() => phone.stop())
  return { home, options, stop, holder: () => readBridgePid(join(home, 'bridge.pid'))?.record }
}

test('a saved message and a changed reply are told at once, and only a real thread is looked at', async () => {
  const heard: string[] = []
  const session = { replyChanged: (o: string) => heard.push(o) }
  const ctx = { session } as unknown as BridgeContext
  const server = new Server({ name: 'bridge', version: '1' })
  const client = new Client({ name: 'supervisor', version: '1' })
  bridgeNotices(server, ctx)
  const changed = supervisorNotices(client, () => heard.push('wake'))
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(b), client.connect(a)])
  for (const owner of ['../x', '', 'trip']) changed(owner)
  ctx.wakeSupervisor?.()
  await waitFor(() => heard.length === 3, 1000, 'both signals')
  expect(heard).toEqual(['', 'trip', 'wake'])
})

test(
  'reuses the bridge while build, key and address stay, replaces it when one changes, and refuses one another client holds',
  async () => {
    const { home, options, stop, holder } = await hosted()
    let build = 'first'
    let birth = 'original'
    const bridge = new MainBridge(
      () => build,
      () => birth,
    )
    const other = new MainBridge()
    try {
      await bridge.attach(options(), home)
      const first = holder()!
      expect(bridge.owns(first.pid)).toBe(true)
      expect(bridge.owns(process.pid)).toBe(false)
      birth = 'reused'
      expect(bridge.owns(first.pid)).toBe(false)
      birth = 'original'
      await expect(other.attach(options(), home)).rejects.toThrow()
      await other.close() // its own tries would race the replacement below
      expect(holder()).toEqual(first)
      await bridge.attach(options(), home)
      expect(holder()).toEqual(first)
      build = 'updated'
      await bridge.attach(options(), home)
      const next = holder()!
      expect(next.instance).not.toBe(first.instance)
      expect(bridge.owns(next.pid)).toBe(true)
      // #1415: a join --replace changes the key while the hosted bridge runs
      writeKeyFile(paths(home).bridgeKey, await newStoredKey())
      await bridge.attach(options(), home)
      expect(holder()!.instance).not.toBe(next.instance)
    } finally {
      await other.close()
      await bridge.close()
      await stop()
    }
  },
  t(30_000),
)

test(
  'restarts a killed hosted bridge without waiting for an owner request',
  async () => {
    const { home, options, stop, holder } = await hosted()
    const bridge = new MainBridge(undefined, undefined, undefined, { baseMs: 20 })
    try {
      await bridge.attach(options(), home)
      const first = holder()!
      process.kill(first.pid, 'SIGKILL')
      const now = () => holder()?.pid ?? first.pid
      await waitFor(() => now() !== first.pid && bridge.owns(now()), 15000, 'a replacement bridge')
    } finally {
      await bridge.close()
      await stop()
    }
  },
  t(45_000),
)
