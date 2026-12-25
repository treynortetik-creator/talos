import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { sleep, t, waitFor } from '@talos-app/testkit'
import { paths } from '../../src/config.ts'
import { newStoredKey, writeKeyFile } from '../../src/keys.ts'
import { mcpEntry } from '../../src/mcp-config.ts'
import { processStartTime } from '../../src/proc-identity.ts'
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

// #733 part B: a bridge that dies (or is stopped by another one taking over) is relaunched by the supervisor itself.
type Params = ConstructorParameters<typeof StdioClientTransport>[0]
async function hosted(
  audit: (e: string, f?: Record<string, string>) => void,
  extra: {
    makeTransport?: (p: Params) => StdioClientTransport
    lockStartOf?: (pid: number) => string | null
    slowMs?: number
    maxMs?: number
    baseMs?: number
  } = {},
) {
  const phone = await startHarness({ startBridge: false })
  const { home } = phone
  const entry = mcpEntry(join(import.meta.dir, '../..'), home, home)
  const options: Options = {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, TALOS_APP_BRIDGE: '1', TALOS_APP_MAIN_RUNTIME: 'sdk' },
    mcpServers: { 'talos-app': entry },
  }
  writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\n`)
  const bridge = new MainBridge(undefined, undefined, audit, { baseMs: 20, ...extra })
  expect(takeLock(home)).toBe(true)
  const holder = () => readBridgePid(join(home, 'bridge.pid'))?.record
  const stop = async () => {
    await bridge.close()
    releaseLock(home)
    await phone.stop()
  }
  return { bridge, options, home, holder, stop }
}

test(
  'restarts a killed hosted bridge by itself, with one audit line, and not after close()',
  async () => {
    const events: string[] = []
    const h = await hosted((e, f) => events.push(`${e}:${f?.why ?? ''}`))
    try {
      await h.bridge.attach(h.options, h.home)
      const first = h.holder()!
      process.kill(first.pid, 'SIGKILL') // the hosted bridge this test started, by its own pid
      await waitFor(() => h.holder() !== undefined && h.holder()!.pid !== first.pid, 15_000, 'a new bridge')
      await waitFor(() => h.bridge.owns(h.holder()!.pid), 15_000, 'the supervisor owns the new bridge')
      await waitFor(() => events.some((e) => e.startsWith('main_bridge_restarted')), 5000, 'the audit line')
      expect(events.filter((e) => e.startsWith('main_bridge_restarted'))).toEqual(['main_bridge_restarted:exited'])
      await h.bridge.close()
      await sleep(t(100)) // timing-ok: negative window: a closed bridge must not come back (base delay is 20 ms)
      expect(events.filter((e) => e.startsWith('main_bridge_restarted'))).toHaveLength(1)
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

test('a first start that fails is tried again by itself, until another supervisor has the home', async () => {
  let made = 0
  let lost = false
  const h = await hosted(() => {}, {
    baseMs: 1,
    maxMs: 5,
    makeTransport: (p) => {
      made++
      return new StdioClientTransport({ ...p, command: 'false', args: [] })
    },
    lockStartOf: (pid) => (lost ? 'another start' : processStartTime(pid)),
  })
  try {
    await expect(h.bridge.attach(h.options, h.home)).rejects.toThrow()
    await waitFor(() => made >= 3, 5_000, 'tries of its own')
    lost = true
    await sleep(t(30)) // the try that runs now ends
    const then = made
    await sleep(t(50)) // timing-ok: negative window, ten times the longest delay
    expect(made).toBe(then)
  } finally {
    await h.stop()
  }
})

test(
  'a bridge that keeps dying is retried with doubling delays, and after eight in a row only slowly, for as long as it takes',
  async () => {
    const events: Array<[string, Record<string, string> | undefined]> = []
    let fault = false
    const h = await hosted((e, f) => events.push([e, f]), {
      baseMs: 1,
      maxMs: 20,
      slowMs: 30,
      // the first launch is real; every relaunch fails at start until the fault is over
      makeTransport: (p) => {
        if (!fault) return new StdioClientTransport(p)
        return new StdioClientTransport({ ...p, command: 'false', args: [] })
      },
    })
    try {
      await h.bridge.attach(h.options, h.home)
      const first = h.holder()!
      fault = true
      process.kill(first.pid, 'SIGKILL')
      const delays = () =>
        events.filter(([e]) => e === 'main_bridge_restart_failed').map(([, f]) => Number(f?.delay_ms))
      await waitFor(() => delays().length >= 10, 30_000, 'two slow tries')
      expect(delays().slice(0, 3)).toEqual([1, 2, 4])
      expect(delays().slice(8, 10)).toEqual([30, 30])
      expect(events.filter(([e]) => e === 'main_bridge_restart_slowed')).toEqual([
        ['main_bridge_restart_slowed', { why: 'exited', attempts: '8' }],
      ])
      fault = false
      await waitFor(() => events.some(([e]) => e === 'main_bridge_restarted'), 15_000, 'the bridge is back by itself')
      await waitFor(() => (h.holder()?.pid ?? first.pid) !== first.pid, 5000, 'its pid file')
      expect(h.bridge.owns(h.holder()!.pid)).toBe(true)
    } finally {
      await h.stop()
    }
  },
  t(60_000),
)
