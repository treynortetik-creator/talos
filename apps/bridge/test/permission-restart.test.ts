// A relay turned on after the session declared nothing is not a relay: enabled is false, so no card is made for a prompt
// that could not have come, and open cards never claim one.
import { describe, expect, test } from 'bun:test'
import { permissionFixture, sleep, waitFor } from '@talos-app/testkit'
import { RELAY_RESTART_NOTICE } from '../src/bridge.ts'
import { startDeclaration } from '../src/permission/start-declaration.ts'
import { startHarness } from './helpers.ts'

describe('PermissionRelay: configured vs declared', () => {
  test('configured on but declared off: not enabled, needs a restart, onRequest makes no card', async () => {
    const h = await startHarness({ config: (c) => ({ ...c, permission_relay: false }) })
    try {
      h.bridge.declarePermissionRelay(false) // what server.ts does when it started with the relay off
      h.bridge.ctx.config.config.permission_relay = true // the owner turns it on live
      const p = h.bridge.ctx.permission
      expect(p.configured).toBe(true)
      expect(p.declared).toBe(false)
      expect(p.enabled).toBe(false)
      expect(p.needsRestart).toBe(true)
      h.bridge.setClientVersion(() => '2.1.312')
      h.bridge.setPermissionSender(async () => {})
      await p.onRequest(permissionFixture('plain_bash').params)
      expect(p.openCount).toBe(0)
      expect(h.relay.frames.some((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')).toBe(false)
    } finally {
      await h.stop()
    }
  })

  test('declared on, then turned off live: off at once, no restart needed', async () => {
    const h = await startHarness({ config: (c) => ({ ...c, permission_relay: true }) })
    try {
      h.bridge.declarePermissionRelay(true)
      expect(h.bridge.ctx.permission.enabled).toBe(true)
      h.bridge.ctx.config.config.permission_relay = false
      expect(h.bridge.ctx.permission.enabled).toBe(false)
      expect(h.bridge.ctx.permission.needsRestart).toBe(false)
    } finally {
      await h.stop()
    }
  })

  test('the owner is told once, across several real polls (the poll interval is injectable)', async () => {
    const h = await startHarness({ config: (c) => ({ ...c, permission_relay: false }), bridge: { pollMs: 100 } })
    try {
      const told = () =>
        h.relay.frames.filter(
          (f) =>
            f.direction === 'from_bridge' &&
            f.raw.type === 'reply' &&
            (f.raw as { message?: { text?: string } }).message?.text === RELAY_RESTART_NOTICE,
        ).length
      let polls = 0
      const real = h.bridge.poll.bind(h.bridge)
      h.bridge.poll = async () => {
        polls++
        return real()
      }
      h.bridge.declarePermissionRelay(false)
      h.bridge.ctx.config.config.permission_relay = true // in memory only: no file event, so only the timer can notice
      await waitFor(() => told() >= 1, 3000, 'notice from a timed poll')
      await sleep(800) // about eight more polls
      expect(told()).toBe(1)
      expect(polls).toBeGreaterThanOrEqual(5) // real timed polls ran in that time, not one
    } finally {
      await h.stop()
    }
  })

  test('the notice names the terminal way as well as the menu bar', () => {
    expect(RELAY_RESTART_NOTICE).toMatch(/Restart my agent/)
    expect(RELAY_RESTART_NOTICE).toMatch(/quit and restart Claude Code in your terminal/)
  })
})

// #2073: SDK Main never declares the channel's permission capability (its .mcp.json server is off), and its own cards do not
// need it: they come through the hub (canUseTool → a `perm` line with sdk: true → hookEnabled). So a restart changes nothing
// there, and the owner must never be told to make one.
describe('what a session records about the relay at start (startDeclaration)', () => {
  test('a terminal Main declares the relay exactly when it is on, and records that', () => {
    expect(startDeclaration({ worker: false, mainSdk: false, relayOn: true })).toEqual({ declare: true, record: true })
    expect(startDeclaration({ worker: false, mainSdk: false, relayOn: false })).toEqual({
      declare: false,
      record: false,
    })
  })
  test('a worker declares nothing and records nothing', () => {
    expect(startDeclaration({ worker: true, mainSdk: false, relayOn: true })).toEqual({ declare: false })
  })
  test('SDK Main declares nothing and records nothing, with the relay on or off', () => {
    expect(startDeclaration({ worker: false, mainSdk: true, relayOn: true })).toEqual({ declare: false })
    expect(startDeclaration({ worker: false, mainSdk: true, relayOn: false })).toEqual({ declare: false })
  })
})

describe('SDK Main: the relay switch needs no restart', () => {
  for (const atStart of [true, false]) {
    test(`relay ${atStart ? 'on' : 'off'} at start: no restart notice, hook cards follow the switch at once, status says declared as configured`, async () => {
      const h = await startHarness({
        config: (c) => ({ ...c, permission_relay: atStart }),
        env: { TALOS_APP_MAIN_RUNTIME: 'sdk' },
        bridge: { pollMs: 100 },
      })
      try {
        const d = startDeclaration({ worker: false, mainSdk: true, relayOn: h.bridge.permissionRelayEnabled })
        if (d.record !== undefined) h.bridge.declarePermissionRelay(d.record) // what server.ts does
        const p = h.bridge.ctx.permission
        h.bridge.ctx.config.config.permission_relay = true // on, or turned on live
        expect(p.needsRestart).toBe(false)
        expect(p.hookEnabled).toBe(true)
        // the channel relay stays off: SDK Main never declared it, so a hook from Main's claude must not wait for a channel
        // twin that cannot come, nor say "another card for this call" (review R1-1)
        expect(p.enabled).toBe(false)
        await sleep(800) // timing-ok: negative window: about eight polls at 100 ms, and no notice
        const told = h.relay.frames.filter(
          (f) =>
            f.direction === 'from_bridge' &&
            f.raw.type === 'reply' &&
            (f.raw as { message?: { text?: string } }).message?.text === RELAY_RESTART_NOTICE,
        ).length
        expect(told).toBe(0)
        h.bridge.ctx.config.config.permission_relay = false
        expect(p.hookEnabled).toBe(false) // off at once too
      } finally {
        await h.stop()
      }
    })
  }
})
