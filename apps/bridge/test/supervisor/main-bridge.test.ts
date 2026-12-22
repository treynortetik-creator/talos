import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { sleep, t, waitFor, waitForDead } from '@talos-app/testkit'
import { paths } from '../../src/config.ts'
import { newStoredKey, writeKeyFile } from '../../src/keys.ts'
import { mcpEntry } from '../../src/mcp-config.ts'
import { processStartTime } from '../../src/proc-identity.ts'
import { releaseLock, takeLock } from '../../src/supervisor/lock.ts'
import { MainBridge } from '../../src/supervisor/main-bridge.ts'
import { readBridgePid } from '../../src/supervisor/takeover.ts'
import { startHarness } from '../helpers.ts'

test(
  'only reuses the same bridge build and refuses a bridge another client holds',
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
      expect(holder()).toEqual(first)
      await bridge.attach(options(), home)
      expect(holder()).toEqual(first)
      build = 'updated'
      await bridge.attach(options(), home)
      const next = holder()!
      expect(next.instance).not.toBe(first.instance)
      expect(bridge.owns(next.pid)).toBe(true)
    } finally {
      await other.close()
      await bridge.close()
      releaseLock(home)
      await phone.stop()
    }
  },
  t(30_000),
)

// #1415: a join --replace changes bridge.key and bridge.env while the hosted bridge runs; the next attach must not reuse it.
test(
  'a changed key or relay address replaces the hosted bridge; the same key and address keep it',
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
    const bridge = new MainBridge(() => 'build')
    const holder = () => readBridgePid(join(home, 'bridge.pid'))?.record
    expect(takeLock(home)).toBe(true)
    try {
      await bridge.attach(options(), home)
      const first = holder()!
      await bridge.attach(options(), home)
      expect(holder()).toEqual(first) // same key, same address: reused
      writeKeyFile(paths(home).bridgeKey, await newStoredKey()) // what join's swap does
      await bridge.attach(options(), home)
      const second = holder()!
      expect(second.instance).not.toBe(first.instance)
      expect(bridge.owns(second.pid)).toBe(true)
      await bridge.attach(options(), home)
      expect(holder()).toEqual(second) // the new bridge is reused in turn
      writeFileSync(join(home, 'bridge.env'), 'TALOS_APP_RELAY_URL=http://127.0.0.1:9\n') // only the address changed
      await bridge.attach(options(), home)
      expect(holder()!.instance).not.toBe(second.instance)
    } finally {
      await bridge.close()
      releaseLock(home)
      await phone.stop()
    }
  },
  t(60_000),
)

// #733 part B: a bridge that dies (or is stopped by another one taking over) is relaunched by the supervisor itself.
type Params = ConstructorParameters<typeof StdioClientTransport>[0]
async function hosted(
  audit: (e: string, f?: Record<string, string>) => void,
  extra: {
    makeTransport?: (p: Params) => StdioClientTransport
    lockStartOf?: (pid: number) => string | null
    slowMs?: number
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
      await sleep(t(300)) // timing-ok: negative window: a closed bridge must not come back (base delay is 20 ms)
      expect(events.filter((e) => e.startsWith('main_bridge_restarted'))).toHaveLength(1)
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

test(
  '#1747: a failed ps on the supervisor’s own pid is not "another supervisor owns the home": the killed bridge is still relaunched',
  async () => {
    const events: string[] = []
    const h = await hosted((e, f) => events.push(`${e}:${f?.why ?? ''}`), {
      lockStartOf: (pid) => (pid === process.pid ? null : processStartTime(pid)),
    })
    try {
      await h.bridge.attach(h.options, h.home)
      const first = h.holder()!
      process.kill(first.pid, 'SIGKILL')
      await waitFor(() => h.holder() !== undefined && h.holder()!.pid !== first.pid, 15_000, 'a new bridge')
      await waitFor(() => events.some((e) => e.startsWith('main_bridge_restarted')), 5000, 'the audit line')
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

test(
  'a bridge that keeps dying is retried with doubling delays, and after eight in a row only slowly, for as long as it takes',
  async () => {
    const events: Array<[string, Record<string, string> | undefined]> = []
    let fault = false
    const h = await hosted((e, f) => events.push([e, f]), {
      slowMs: t(1500),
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
      expect(delays().slice(0, 3)).toEqual([20, 40, 80])
      expect(delays().slice(8, 10)).toEqual([t(1500), t(1500)])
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

test(
  'a new start of Main (Restart agent on the phone) does not wait for the next slow try',
  async () => {
    const events: string[] = []
    let fault = false
    const h = await hosted((e) => events.push(e), {
      slowMs: 3_600_000,
      makeTransport: (p) => new StdioClientTransport(fault ? { ...p, command: 'false', args: [] } : p),
    })
    try {
      await h.bridge.attach({ ...h.options }, h.home) // attach puts its own server in the options it is given
      const first = h.holder()!
      fault = true
      process.kill(first.pid, 'SIGKILL')
      await waitFor(() => events.includes('main_bridge_restart_slowed'), 20_000, 'only slow tries left')
      fault = false
      await h.bridge.attach(h.options, h.home)
      await waitFor(() => (h.holder()?.pid ?? first.pid) !== first.pid, 5000, 'its pid file')
      expect(h.bridge.owns(h.holder()!.pid)).toBe(true)
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

test(
  'a start of Main that fails on the dead bridge does not end the tries: the bridge comes back by itself',
  async () => {
    const events: string[] = []
    let fault = false
    const h = await hosted((e) => events.push(e), {
      slowMs: 300,
      makeTransport: (p) => new StdioClientTransport(fault ? { ...p, command: 'false', args: [] } : p),
    })
    try {
      await h.bridge.attach({ ...h.options }, h.home)
      const first = h.holder()!
      fault = true
      process.kill(first.pid, 'SIGKILL')
      await waitFor(() => events.includes('main_bridge_restart_slowed'), 20_000, 'only slow tries left')
      // twice: the second one finds no bridge that ran, only the one still being retried
      await expect(h.bridge.attach({ ...h.options }, h.home)).rejects.toThrow()
      await expect(h.bridge.attach({ ...h.options }, h.home)).rejects.toThrow()
      fault = false
      await waitFor(() => events.includes('main_bridge_restarted'), 20_000, 'the bridge is back')
      await waitFor(() => (h.holder()?.pid ?? first.pid) !== first.pid, 5000, 'its pid file')
      expect(h.bridge.owns(h.holder()!.pid)).toBe(true)
    } finally {
      await h.stop()
    }
  },
  t(60_000),
)

test(
  'the owner’s Restart closes the bridge, and the start after it fails: the bridge still comes back by itself',
  async () => {
    const events: string[] = []
    let fault = false
    const h = await hosted((e) => events.push(e), {
      makeTransport: (p) => new StdioClientTransport(fault ? { ...p, command: 'false', args: [] } : p),
    })
    try {
      await h.bridge.attach({ ...h.options }, h.home)
      const first = h.holder()!
      fault = true
      await h.bridge.closeForRestart()
      expect(h.bridge.owns(first.pid)).toBe(false)
      await expect(h.bridge.attach({ ...h.options }, h.home)).rejects.toThrow()
      await waitFor(() => events.includes('main_bridge_restart_failed'), 10_000, 'it is tried again without a tap')
      fault = false
      await waitFor(() => events.includes('main_bridge_restarted'), 20_000, 'the bridge is back')
      await waitFor(() => (h.holder()?.pid ?? first.pid) !== first.pid, 5000, 'its pid file')
      expect(h.bridge.owns(h.holder()!.pid)).toBe(true)
    } finally {
      await h.stop()
    }
  },
  t(60_000),
)

test(
  'a first start that fails hosts nothing and retries nothing: there was no bridge to bring back',
  async () => {
    let launches = 0
    const h = await hosted(() => {}, {
      slowMs: 50,
      makeTransport: (p) => {
        launches++
        return new StdioClientTransport({ ...p, command: 'false', args: [] })
      },
    })
    try {
      await expect(h.bridge.attach({ ...h.options }, h.home)).rejects.toThrow()
      await sleep(t(400)) // timing-ok: negative window: several base and slow delays
      expect(launches).toBe(1)
    } finally {
      await h.stop()
    }
  },
  t(30_000),
)

test(
  'close() while a start of Main is failing ends it: the bridge that ran before is not brought back',
  async () => {
    const events: string[] = []
    let made = 0
    class SlowFail extends StdioClientTransport {
      override async start() {
        await sleep(t(300)) // timing-ok: holds the launch open so close() lands during it
        throw new Error('does not start')
      }
    }
    const h = await hosted((e) => events.push(e), {
      slowMs: 50,
      makeTransport: (p) => (++made === 1 ? new StdioClientTransport(p) : new SlowFail(p)),
    })
    try {
      await h.bridge.attach({ ...h.options }, h.home)
      // caught by hand: expect().rejects would wait here, and close() has to land while the start is still open
      const failed = h.bridge.attach({ ...h.options, env: { ...h.options.env, OTHER: '1' } }, h.home).then(
        () => 'started',
        (e: Error) => e.constructor.name,
      )
      await waitFor(() => made === 2, 10_000, 'the second start')
      await h.bridge.close()
      expect(await failed).toBe('Cancelled')
      await sleep(t(400)) // timing-ok: negative window: several base and slow delays
      expect(made).toBe(2)
      expect(events).toEqual([])
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

/** A transport whose start waits, so a relaunch is observably "in flight". */
class SlowTransport extends StdioClientTransport {
  override async start() {
    await sleep(t(600)) // timing-ok: holds the relaunch open so the test can act during it
    return super.start()
  }
}

/**
 * A relaunch transport that spawns its bridge late and then keeps the handshake waiting, so the process is observably alive
 * when close() lands. close() cancels a launch only once connect() returns, so that process outlives close() by design.
 */
class LateTransport extends StdioClientTransport {
  settled = false
  spawnedPid: number | null = null
  override async start() {
    try {
      await sleep(t(600)) // timing-ok: holds the relaunch open so the test can act during it
      await super.start()
      this.spawnedPid = this.pid // the SDK clears pid when it closes the process, so keep it
      await sleep(t(HANDSHAKE_HOLD_MS)) // timing-ok: stands in for a bridge that is slow to answer under load
    } finally {
      this.settled = true
    }
  }
}
const HANDSHAKE_HOLD_MS = 1500

test(
  'close() during a relaunch stops it: no revived bridge, no new try, no audit line',
  async () => {
    const events: string[] = []
    const made: StdioClientTransport[] = []
    const h = await hosted((e) => events.push(e), {
      makeTransport: (p) => {
        const tr = made.length === 0 ? new StdioClientTransport(p) : new LateTransport(p)
        made.push(tr)
        return tr
      },
    })
    try {
      await h.bridge.attach(h.options, h.home)
      process.kill(h.holder()!.pid, 'SIGKILL')
      await waitFor(() => made.length === 2, 15_000, 'the relaunch started')
      await h.bridge.close() // lands while the relaunch is still starting its process
      const late = made[1] as LateTransport
      // close() only signals what is live: the cancelled launch undoes itself when its handshake returns. Wait for that,
      // then for the process it spawned (if it got that far) to be dead, instead of a fixed time.
      await waitFor(() => late.settled, t(30_000), 'the cancelled launch finished')
      if (late.spawnedPid !== null) {
        expect(await waitForDead(late.spawnedPid, t(15_000))).toBe(true)
      }
      await sleep(t(300)) // timing-ok: negative window, started only after the launch is over: several base delays (20 ms) of a retry
      expect(made).toHaveLength(2)
      expect(events.filter((e) => e.startsWith('main_bridge_restart'))).toEqual([])
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

test(
  'attach() during a relaunch waits for it and reuses it: one launch, a working proxy',
  async () => {
    const made: StdioClientTransport[] = []
    const h = await hosted(() => {}, {
      makeTransport: (p) => {
        const tr = made.length === 0 ? new StdioClientTransport(p) : new SlowTransport(p)
        made.push(tr)
        return tr
      },
    })
    try {
      const pristine = { ...h.options, mcpServers: { ...h.options.mcpServers } } // attach rewrites h.options
      await h.bridge.attach(h.options, h.home)
      process.kill(h.holder()!.pid, 'SIGKILL')
      await waitFor(() => made.length === 2, 15_000, 'the relaunch started')
      const next: Options = pristine
      await h.bridge.attach(next, h.home)
      expect(made).toHaveLength(2)
      const proxy = (next.mcpServers!['talos-app'] as unknown as { instance: { connect(t: unknown): Promise<void> } })
        .instance
      const [a, b] = InMemoryTransport.createLinkedPair()
      await proxy.connect(a)
      const c = new Client({ name: 'test', version: '1' })
      await c.connect(b)
      expect((await c.listTools()).tools.length).toBeGreaterThan(0)
      await c.close()
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

test(
  'a failed timed relaunch leaves Main’s proxy session alive; the next good relaunch serves it',
  async () => {
    let launches = 0
    const h = await hosted(() => {}, {
      makeTransport: (p) =>
        ++launches === 2 ? new StdioClientTransport({ ...p, command: 'false', args: [] }) : new StdioClientTransport(p),
    })
    try {
      await h.bridge.attach(h.options, h.home)
      const proxy = (
        h.options.mcpServers!['talos-app'] as unknown as { instance: { connect(t: unknown): Promise<void> } }
      ).instance
      const [a, b] = InMemoryTransport.createLinkedPair()
      await proxy.connect(a)
      const c = new Client({ name: 'test', version: '1' })
      await c.connect(b)
      process.kill(h.holder()!.pid, 'SIGKILL')
      await waitFor(() => launches === 3, 20_000, 'the failed try, then the good one')
      await waitFor(() => h.holder() !== undefined && h.bridge.owns(h.holder()!.pid), 15_000, 'the new bridge')
      expect((await c.listTools()).tools.length).toBeGreaterThan(0)
      await c.close()
    } finally {
      await h.stop()
    }
  },
  t(45_000),
)

// The note reflex's off switch (TALOS_MEMORY_REFLEX_OFF) is read by the hosted bridge's own lookup, so Main's launch environment
// has to reach that process: a switch set for Main stops the pointers in the owner's messages.
test(
  "the hosted bridge is started with Main's launch environment, so Main's note-reflex switch reaches its lookup",
  async () => {
    const phone = await startHarness({ startBridge: false })
    const { home } = phone
    const entry = mcpEntry(join(import.meta.dir, '../..'), home, home)
    writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\n`)
    const seen: Array<Record<string, string> | undefined> = []
    const bridge = new MainBridge(() => 'build', undefined, undefined, {
      makeTransport: (p) => {
        seen.push(p.env)
        return new StdioClientTransport(p)
      },
    })
    expect(takeLock(home)).toBe(true)
    try {
      await bridge.attach(
        {
          cwd: home,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TALOS_APP_BRIDGE: '1',
            TALOS_APP_MAIN_RUNTIME: 'sdk',
            TALOS_MEMORY_REFLEX_OFF: '1',
          },
          mcpServers: { 'talos-app': entry },
        },
        home,
      )
      expect(seen[0]?.TALOS_MEMORY_REFLEX_OFF).toBe('1')
    } finally {
      await bridge.close()
      releaseLock(home)
      await phone.stop()
    }
  },
  t(30_000),
)
