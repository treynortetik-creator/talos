import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { t, waitFor } from '@talos-app/testkit'
import { paths } from '../../src/config.ts'
import { newStoredKey, writeKeyFile } from '../../src/keys.ts'
import { mcpEntry } from '../../src/mcp-config.ts'
import { releaseLock, takeLock } from '../../src/supervisor/lock.ts'
import { MainBridge } from '../../src/supervisor/main-bridge.ts'
import { readBridgePid } from '../../src/supervisor/takeover.ts'
import { startHarness } from '../helpers.ts'

test(
  'reuses the bridge while build, key and address stay, replaces it when one changes, and refuses one another client holds',
  async () => {
    const phone = await startHarness({ startBridge: false })
    const { home } = phone
    const entry = mcpEntry(join(import.meta.dir, '../..'), home, home)
    const options = (): Options => ({
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, TALOS_APP_BRIDGE: '1', TALOS_APP_MAIN_RUNTIME: 'sdk' },
      mcpServers: { 'talos-app': entry },
    })
    writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\n`)
    let build = 'first'
    let birth = 'original'
    const bridge = new MainBridge(
      () => build,
      () => birth,
    )
    const other = new MainBridge()
    const holder = () => readBridgePid(join(home, 'bridge.pid'))?.record
    expect(takeLock(home)).toBe(true)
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
      releaseLock(home)
      await phone.stop()
    }
  },
  t(30_000),
)

test(
  'restarts a killed hosted bridge without waiting for an owner request',
  async () => {
    const phone = await startHarness({ startBridge: false })
    const { home } = phone
    const entry = mcpEntry(join(import.meta.dir, '../..'), home, home)
    const options: Options = {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, TALOS_APP_BRIDGE: '1', TALOS_APP_MAIN_RUNTIME: 'sdk' },
      mcpServers: { 'talos-app': entry },
    }
    writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\n`)
    const bridge = new MainBridge(undefined, undefined, undefined, { baseMs: 20 })
    expect(takeLock(home)).toBe(true)
    const holder = () => readBridgePid(join(home, 'bridge.pid'))?.record
    try {
      await bridge.attach(options, home)
      const first = holder()!
      process.kill(first.pid, 'SIGKILL')
      await waitFor(
        () => {
          const pid = holder()?.pid
          return pid !== undefined && pid !== first.pid && bridge.owns(pid)
        },
        15000,
        'a replacement bridge',
      )
    } finally {
      await bridge.close()
      releaseLock(home)
      await phone.stop()
    }
  },
  t(45_000),
)
