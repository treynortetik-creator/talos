import { describe, expect, test } from 'bun:test'
import { permissionFixture, sleep } from '@talos-app/testkit'
import { RELAY_RESTART_NOTICE } from '../src/bridge.ts'
import { startDeclaration } from '../src/permission/start-declaration.ts'
import { startHarness, systemNotices } from './helpers.ts'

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

describe('SDK Main: the relay switch needs no restart', () => {
  for (const atStart of [true, false]) {
    test(`relay ${atStart ? 'on' : 'off'} at start: no restart notice, hook cards follow the switch at once`, async () => {
      const h = await startHarness({
        config: (c) => ({ ...c, permission_relay: atStart }),
        env: { TALOS_APP_MAIN_RUNTIME: 'sdk' },
        bridge: { pollMs: 25 },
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
        await sleep(200) // timing-ok: negative window: about eight polls at 25 ms, and no notice
        expect(systemNotices(h)).not.toContain(RELAY_RESTART_NOTICE)
        h.bridge.ctx.config.config.permission_relay = false
        expect(p.hookEnabled).toBe(false) // off at once too
      } finally {
        await h.stop()
      }
    })
  }
})
