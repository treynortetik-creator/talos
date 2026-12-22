// #2181: the owner's Restart from the phone also replaces a hosted bridge that is frozen, or alive but not connected to the relay
// (restart-wiring.ts, main-request.ts). A real bridge process, hosted by a real MainBridge, taken through the same path a phone tap
// goes: PhoneRestart writes the request, the restart actor takes it, stops Main, closes the bridge when it is not live and
// connected, and starts Main (which attaches a bridge again).
import { afterEach, describe, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { createDeviceKey, type MainLaunchConfig, type MainStatus, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { t, waitFor, waitForPidToVanish } from '@talos-app/testkit'
import { writeAgentRequest } from '../../src/agent-recover.ts'
import { DeviceStore } from '../../src/devices.ts'
import { mcpEntry } from '../../src/mcp-config.ts'
import { processStartTime } from '../../src/proc-identity.ts'
import { bridgeLiveness } from '../../src/status-file.ts'
import { releaseLock, takeLock } from '../../src/supervisor/lock.ts'
import { MainBridge } from '../../src/supervisor/main-bridge.ts'
import { PhoneRestart } from '../../src/supervisor/phone-restart.ts'
import { restartActorWiring } from '../../src/supervisor/restart-wiring.ts'
import { readBridgePid } from '../../src/supervisor/takeover.ts'
import { startHarness, stopRelay } from '../helpers.ts'

const phoneKey = await createDeviceKey()
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/** Every bridge pid a test saw, with its start time: a leftover (a frozen one included) gets SIGKILL in cleanup, and only that one. */
const seen: Array<{ pid: number; start: string | null }> = []
afterEach(() => {
  for (const s of seen.splice(0)) {
    if (s.start && processStartTime(s.pid) === s.start) {
      try {
        process.kill(s.pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }
})

type Rig = Awaited<ReturnType<typeof rig>>
async function rig(
  o: { closeBridge?: (real: () => Promise<void>) => Promise<void>; closeBridgeMs?: number; startFails?: boolean } = {},
) {
  const phone = await startHarness({ startBridge: false })
  const { home } = phone
  const entry = mcpEntry(join(import.meta.dir, '../..'), home, home)
  const options = (): Options => ({
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, TALOS_APP_BRIDGE: '1', TALOS_APP_MAIN_RUNTIME: 'sdk' },
    mcpServers: { 'talos-app': entry },
  })
  writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\n`)
  const bridge = new MainBridge(undefined, undefined, () => {}, { baseMs: 20 })
  expect(takeLock(home)).toBe(true)
  cleanups.push(async () => {
    await bridge.close()
    releaseLock(home)
    await phone.stop().catch(() => {}) // a test that stopped the relay itself
  })
  const holder = () => readBridgePid(join(home, 'bridge.pid'))?.record
  const attach = async () => {
    await bridge.attach(options(), home)
    const h = holder()!
    seen.push({ pid: h.pid, start: processStartTime(h.pid) })
    return h.pid
  }
  const connected = () => {
    const b = bridgeLiveness(join(home, 'status.json'), Date.now())
    return b.state === 'live' && b.relayConnected
  }
  const devices = join(home, 'devices.json')
  new DeviceStore(devices).pin(
    { id: phoneKey.deviceId, name: 'Phone', pubkey_jwk: phoneKey.publicJwk },
    new Date().toISOString(),
  )
  const calls: string[] = []
  const x = { status: { phase: 'running' } as Partial<MainStatus>, ahead: 0, nowShift: 0 }
  const real = () => bridge.closeForRestart()
  const launchedAt = Math.trunc(Date.now())
  const actor = restartActorWiring({
    home,
    userHome: '/home/alex',
    audit: () => {},
    main: {
      status: () => ({ sessionId: null, restarts: [], ...x.status }),
      launchEnv: () => null,
      stop: async () => {
        calls.push('stop')
        x.status = { phase: 'stopped' }
      },
      start: async () => {
        calls.push('start')
        if (o.startFails) throw new Error('refused before it reached the bridge')
        await attach()
        x.status = { phase: 'running' }
      },
    } as never,
    host: { clientActivities: async () => [] },
    stoppedFlag: join(home, 'supervisor-stopped'),
    readConfig: () =>
      ({
        agentDir: home,
        claudePath: 'auto',
        args: [],
        env: {},
        autoConfirmRestart: false,
        runtime: 'sdk',
      }) as unknown as MainLaunchConfig,
    resolveClaude: () => '/home/alex/.local/bin/claude',
    loginEnv: { current: () => null },
    extras: () => undefined,
    pinnedKey: (id) => new DeviceStore(devices).pinnedKey(id),
    closeBridge: async () => {
      calls.push('close')
      await (o.closeBridge ?? ((r) => r()))(real)
    },
    reviveBridge: async () => bridge.retryIfDown(),
    ...(o.closeBridgeMs ? { closeBridgeMs: o.closeBridgeMs } : {}),
    bridgeNow: () => Date.now() + x.nowShift,
  })
  // a request stamped before the actor's own start is not acted on
  await waitFor(() => Date.now() > launchedAt + 1, 2_000, 'the clock moves past the actor start')
  const taps: Array<Record<string, unknown>> = []
  const answers: unknown[] = []
  const pr = new PhoneRestart({
    home,
    now: () => Date.now() + x.ahead,
    sleep: async () => {
      await actor.tick() // each look at the files is one turn of the supervisor's loop
    },
    audit: () => {},
    pinnedKey: (id) => new DeviceStore(devices).pinnedKey(id),
    active: () => true,
    call: async (body) => {
      if ('control_id' in body) answers.push(body)
      return { tap: 'control_id' in body ? null : (taps.shift() ?? null) }
    },
  })
  const tap = async () => {
    taps.push(
      await signOwnerFrame(
        {
          v: 1,
          type: 'agent.recover',
          id: newUlid(),
          ts: new Date(Date.now() + 1_000).toISOString(),
          device_id: phoneKey.deviceId,
          control_id: newUlid(),
          action: 'restart',
        },
        phoneKey.privateKey,
      ),
    )
    await pr.poll()
    for (let i = 0; i < 3; i++) await actor.tick()
    return answers.at(-1)
  }
  return { phone, home, attach, holder, connected, calls, x, tap, answers, actor, bridge }
}

async function connectedBridge(r: Rig) {
  const pid = await r.attach()
  await waitFor(r.connected, 15_000, 'the hosted bridge is live and connected')
  return pid
}

describe('the owner’s Restart replaces a bridge that is not live and connected', () => {
  it(
    'a frozen hosted bridge (SIGSTOP): one tap gives a new bridge and the old process is gone',
    async () => {
      const r = await rig()
      const old = await connectedBridge(r)
      process.kill(old, 'SIGSTOP') // the hosted bridge this test started, by its own pid
      r.x.nowShift = 60_000 // its heartbeat has stopped: the status file is a minute old
      expect(await r.tap()).toMatchObject({ outcome: 'restarting' })
      expect(r.calls).toEqual(['stop', 'close', 'start'])
      const fresh = r.holder()!.pid
      expect(fresh).not.toBe(old)
      expect(await waitForPidToVanish(old)).toBe(true)
      expect(r.bridge.owns(fresh)).toBe(true)
      // the SDK asks 2 s for a clean end, signals TERM and waits 2 s more (a stopped process only dies of KILL): about 4 s
    },
    t(60_000),
  )

  it(
    'a bridge that is alive but whose status says the relay is not connected is replaced',
    async () => {
      const r = await rig()
      const old = await connectedBridge(r)
      await stopRelay(r.phone.relay)
      await waitFor(() => !r.connected(), 20_000, 'the status says the relay is not connected')
      expect(await r.tap()).toMatchObject({ outcome: 'restarting' })
      expect(r.calls).toEqual(['stop', 'close', 'start'])
      expect(r.holder()!.pid).not.toBe(old)
      expect(await waitForPidToVanish(old)).toBe(true)
    },
    t(90_000),
  )

  it(
    'a live and connected bridge keeps its process: Main restarts and nothing else',
    async () => {
      const r = await rig()
      const old = await connectedBridge(r)
      expect(await r.tap()).toMatchObject({ outcome: 'restarting' })
      expect(r.calls).toEqual(['stop', 'start'])
      expect(r.holder()!.pid).toBe(old)
    },
    t(60_000),
  )

  it(
    'an agent’s own restart (no proof) leaves even a frozen bridge alone',
    async () => {
      const r = await rig()
      const old = await connectedBridge(r)
      process.kill(old, 'SIGSTOP')
      r.x.nowShift = 60_000
      writeAgentRequest(r.home, newUlid(), Date.now(), {})
      for (let i = 0; i < 4; i++) await r.actor.tick()
      expect(r.calls).toEqual(['stop', 'start']) // it did restart Main, and never closed the bridge
      process.kill(old, 'SIGCONT')
      expect(r.holder()!.pid).toBe(old)
    },
    t(60_000),
  )

  it(
    'a close that fails, or takes its whole time, does not stop Main from starting',
    async () => {
      for (const closeBridge of [
        async () => {
          throw new Error('close failed')
        },
        () => new Promise<void>(() => {}), // never ends
      ]) {
        const r = await rig({ closeBridge, closeBridgeMs: t(300) })
        await connectedBridge(r)
        r.x.nowShift = 60_000
        expect(await r.tap()).toMatchObject({ outcome: 'restarting' })
        expect(r.calls).toEqual(['stop', 'close', 'start'])
        expect(r.x.status.phase).toBe('running')
      }
    },
    t(120_000),
  )

  it(
    'a start that is refused before it reaches the bridge: the closed bridge comes back by itself',
    async () => {
      const r = await rig({ startFails: true })
      const old = await connectedBridge(r)
      r.x.nowShift = 60_000
      await r.tap().catch(() => {}) // the supervisor's loop logs a tick that throws
      expect(r.calls).toEqual(['stop', 'close', 'start'])
      await waitFor(() => (r.holder()?.pid ?? old) !== old, 15_000, 'a new bridge without another tap')
      const fresh = r.holder()!.pid
      seen.push({ pid: fresh, start: processStartTime(fresh) })
      await waitFor(() => r.bridge.owns(fresh), 5_000, 'it is hosted here')
    },
    t(60_000),
  )

  it(
    'closing a frozen hosted bridge ends the process by itself, in a few seconds, and no second bridge comes beside it',
    async () => {
      const r = await rig()
      const old = await connectedBridge(r)
      process.kill(old, 'SIGSTOP')
      const began = Date.now()
      await r.bridge.close()
      expect(Date.now() - began).toBeLessThan(t(10_000))
      expect(await waitForPidToVanish(old)).toBe(true)
      expect(r.bridge.owns(old)).toBe(false)
    },
    t(60_000),
  )
})
