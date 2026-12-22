// Restart agent while the agent's bridge is down, through the real relay: the Mac's helper fetches the owner's tap once, says what
// came of it, and the phone hears it. Nothing is held for a Mac that is away, and one restart runs at a time.
import {
  HELPER_FRESH_MS,
  HELPER_RESTART_GAP_MS,
  HELPER_RESTART_TEXT,
  HELPER_TAP_HOLD_MS,
  HELPER_TAP_SETTLE_MS,
  newUlid,
} from '@talos-app/protocol'
import { FakeBridge, realClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'

vi.setConfig({ testTimeout: t(20_000) })

const ROUTE = '/bridge/restart'
let r: RealRelay | null = null
let ahead = 0
afterEach(async () => {
  await r?.stop()
  r = null
  ahead = 0
})

async function rig() {
  // only `now` moves ahead: the timers stay real, so a jump never fires them
  r = await startRealRelay({ clock: { ...realClock, now: () => Date.now() + ahead } })
  const owner = await r.owner()
  const app = r.app(owner)
  await app.connect()
  const rel = r
  const poll = async () => {
    const res = await rel.bridgePost(ROUTE, {})
    expect(res.status).toBe(200)
    return ((await res.json()) as { tap: Record<string, unknown> | null }).tap
  }
  const settle = (control_id: unknown, outcome: string) => rel.bridgePost(ROUTE, { control_id, outcome })
  const tap = async () => {
    const f = await app.sendAgentRecover('restart')
    await app.expectFrame('ack', (x) => x.ref === f.id)
    return f
  }
  const refused = async (action = 'restart') => {
    const f = await app.sendAgentRecover(action)
    return app.expectFrame('error', (e) => e.ref === f.id)
  }
  const liveBridge = () =>
    new FakeBridge({ relayWs: rel.wsBase, key: rel.bridgeKey, verifyOwner: false, consume: 'manual' }).connect()
  return { rel, owner, app, poll, settle, tap, refused, liveBridge }
}

describe('restart while the agent is disconnected', () => {
  it('works: the helper gets the signed tap exactly as sent, once, and the phone hears that the Mac is restarting it', async () => {
    const { app, poll, settle, tap } = await rig()
    expect(await poll()).toBeNull()
    await app.expectFrame('presence', (p) => p.bridge_online === false && p.restart_helper === true)
    const f = await tap()
    expect(await poll()).toEqual(f)
    expect(await poll()).toBeNull()
    expect((await settle(f.control_id, 'restarting')).status).toBe(200)
    expect(await app.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)).toMatchObject({
      ok: true,
      text: HELPER_RESTART_TEXT.restarting,
    })
    expect((await settle(f.control_id, 'restarting')).status).toBe(409)
  })

  it('the Mac is offline: with no helper heard from lately the phone is told so at once and nothing is held', async () => {
    const { poll, refused } = await rig()
    expect((await refused()).code).toBe('mac_offline')
    expect(await poll()).toBeNull()
    ahead += HELPER_FRESH_MS + 1
    expect((await refused()).code).toBe('mac_offline')
    expect(await poll()).toBeNull()
  })

  it('a second tap while one is running is refused in words and never reaches the Mac, until the gap is over', async () => {
    const { poll, settle, tap, refused } = await rig()
    await poll()
    const f = await tap()
    expect((await refused()).code).toBe('rate_limited') // waiting for the helper
    expect(await poll()).toEqual(f)
    expect((await refused()).code).toBe('rate_limited') // the helper has it
    await settle(f.control_id, 'restarting')
    expect((await refused()).message).toContain('already')
    expect(await poll()).toBeNull()
    ahead += HELPER_RESTART_GAP_MS + 1
    await poll()
    const again = await tap()
    expect(await poll()).toEqual(again)
  })

  it('the same frame sent again after it ran is acked and not held again', async () => {
    const { app, poll, settle, tap } = await rig()
    await poll()
    const f = await tap()
    await poll()
    await settle(f.control_id, 'refused')
    app.send(f)
    await sleep(t(80))
    expect(await poll()).toBeNull()
  })

  it('a refusal at the Mac reaches the phone in words, and the owner can try again at once', async () => {
    const { app, poll, settle, tap } = await rig()
    await poll()
    const f = await tap()
    await poll()
    await settle(f.control_id, 'not_paired')
    expect(await app.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)).toMatchObject({
      ok: false,
      text: HELPER_RESTART_TEXT.not_paired,
    })
    await tap()
  })

  it('an unpaired device is refused: its tap is never held, and nothing it is sent mentions the helper', async () => {
    const { rel, app, owner, poll } = await rig()
    const early = rel.app(await rel.owner({ pinned: false, credentialId: 'cred-2' }))
    await early.connect() // before the helper is heard: it would learn of it from `presence`
    await poll()
    await app.expectFrame('presence', (p) => p.restart_helper === true)
    const late = rel.app(await rel.owner({ pinned: false, credentialId: 'cred-3' }))
    await late.connect() // after: from its `ready`
    for (const stranger of [early, late]) await stranger.sendAgentRecover('restart')
    await sleep(t(120))
    expect(await poll()).toBeNull()
    for (const stranger of [early, late]) {
      expect(stranger.rec.of('ready', 'in')).toHaveLength(1)
      expect(stranger.rec.of('ack', 'in')).toHaveLength(0)
      expect(stranger.rec.frames.filter((f) => f.direction === 'in' && f.text.includes('restart_helper'))).toEqual([])
    }
    expect(early.rec.of('presence', 'in').length).toBeGreaterThan(0) // it was told of a change, without the field
    // a paired device loses the field with its pairing, on a socket that is already open
    const before = app.rec.frames.length
    rel.auth.core.setPinned(owner.device.deviceId, false)
    rel.runtime.hub.revalidateApps()
    ahead += HELPER_FRESH_MS + 1
    await poll()
    await sleep(t(120))
    const after = app.rec.frames.slice(before).filter((f) => f.direction === 'in')
    expect(after.some((f) => f.frame.type === 'presence')).toBe(true)
    expect(after.filter((f) => f.text.includes('restart_helper'))).toEqual([])
  })

  it('a device paired while its socket is open hears about the helper then', async () => {
    const { rel, poll } = await rig()
    await poll()
    const fresh = await rel.owner({ pinned: false, credentialId: 'cred-2' })
    const app = rel.app(fresh)
    await app.connect()
    rel.auth.core.setPinned(fresh.device.deviceId, true)
    rel.runtime.hub.revalidateApps()
    await app.expectFrame('ready', (x) => x.presence.restart_helper === true)
  })

  it('a device revoked between its tap and the helper’s next look is refused', async () => {
    const { rel, owner, poll, tap } = await rig()
    await poll()
    await tap()
    rel.auth.core.setPinned(owner.device.deviceId, false)
    expect(await poll()).toBeNull()
  })

  it('a tap nobody fetched, or one whose outcome never came, runs out and is never handed over late', async () => {
    const { poll, settle, tap } = await rig()
    await poll()
    await tap()
    ahead += HELPER_TAP_HOLD_MS + 1
    expect(await poll()).toBeNull()
    const f = await tap()
    expect(await poll()).toEqual(f)
    ahead += HELPER_TAP_SETTLE_MS + 1
    expect((await settle(f.control_id, 'restarting')).status).toBe(409)
  })

  it('an agent that came back on its own is not restarted by the tap that was waiting', async () => {
    const { app, poll, tap, liveBridge } = await rig()
    await poll()
    await tap()
    const bridge = await liveBridge()
    const p = await app.expectFrame('presence', (x) => x.bridge_online === true)
    expect(p.restart_helper).toBeUndefined()
    expect(await poll()).toBeNull()
    expect(bridge.rec.of('agent.recover', 'in')).toHaveLength(0)
  })

  it('only the Mac’s key may ask or answer, and only in the exact shape', async () => {
    const { rel, owner, poll, settle, tap } = await rig()
    await poll()
    const f = await tap()
    expect((await rel.post(ROUTE, {}, owner)).status).toBe(401)
    expect((await rel.post(ROUTE, { control_id: f.control_id, outcome: 'restarting' }, null)).status).toBe(401)
    expect((await settle(f.control_id, 'restarting')).status).toBe(409) // not fetched yet
    expect((await settle(f.control_id, 'something else')).status).toBe(400)
    expect(await poll()).toEqual(f)
    expect((await settle(newUlid(), 'restarting')).status).toBe(409)
  })

  it('stop and start are not held: they still say the Mac is offline', async () => {
    const { poll, refused } = await rig()
    await poll()
    for (const action of ['stop', 'start']) expect((await refused(action)).code).toBe('mac_offline')
    expect((await refused('restore_last_good')).message).toContain('needs the Mac now')
    expect(await poll()).toBeNull()
  })
})

describe('an older tap still queued for a hung agent is not a second restart', () => {
  /** Restarts the returned bridge was handed; a stop or start queued beside them still arrives. */
  const handed = async (r: Awaited<ReturnType<typeof rig>>) => {
    const bridge = await r.liveBridge()
    await sleep(t(150))
    return bridge.rec.of('agent.recover', 'in').map((f) => f.action)
  }
  /** The agent hangs with its bridge still connected, `queued` is tapped, then the bridge drops. */
  const hungWith = async (r: Awaited<ReturnType<typeof rig>>, queued: () => Promise<unknown>) => {
    const hung = await r.liveBridge()
    await r.app.expectFrame('presence', (x) => x.bridge_online === true)
    await queued()
    await r.app.expectFrame('presence', (x) => x.queue_depth > 0)
    await hung.close()
    await waitFor(() => !r.rel.runtime.hub.bridgeOnline())
    await r.poll()
  }

  it('without a later tap the queued one still reaches the agent when it comes back', async () => {
    const r = await rig()
    await hungWith(r, () => r.tap())
    expect(await handed(r)).toEqual(['restart'])
  })

  it('the helper restarted it: every restart queued before is dropped, from any device; a stop is not', async () => {
    const r = await rig()
    const second = r.rel.app(await r.rel.owner({ credentialId: 'cred-2' }))
    await second.connect()
    await hungWith(r, async () => {
      await r.tap()
      await r.tap()
      const f = await second.sendAgentRecover('restart')
      await second.expectFrame('ack', (x) => x.ref === f.id)
      const stop = await r.app.sendAgentRecover('stop')
      await r.app.expectFrame('ack', (x) => x.ref === stop.id)
    })
    const f = await r.tap()
    expect(await r.poll()).toEqual(f)
    expect((await r.settle(f.control_id, 'restarting')).status).toBe(200)
    expect(await handed(r)).toEqual(['stop'])
  })

  it('also when the helper’s answer never arrives: the request may have run all the same', async () => {
    const r = await rig()
    await hungWith(r, () => r.tap())
    const f = await r.tap()
    expect(await r.poll()).toEqual(f)
    expect(await handed(r)).toEqual([])
  })

  it('also when the agent came back by itself before the helper fetched the newer tap', async () => {
    const r = await rig()
    await hungWith(r, () => r.tap())
    await r.tap()
    expect(await handed(r)).toEqual([])
    expect(await r.poll()).toBeNull()
  })

  it('also one queued while the helper was acting: the bridge came up, took it, and dropped again', async () => {
    const r = await rig()
    await r.poll()
    const f = await r.tap()
    expect(await r.poll()).toEqual(f)
    await hungWith(r, () => r.tap())
    expect((await r.settle(f.control_id, 'restarting')).status).toBe(200)
    expect(await handed(r)).toEqual([])
  })

  it('a dropped one the phone sends again is acked and stays dropped', async () => {
    const r = await rig()
    let old: Record<string, unknown> = {}
    await hungWith(r, async () => {
      old = await r.tap()
    })
    const f = await r.tap()
    await r.poll()
    await r.settle(f.control_id, 'restarting')
    r.app.send(old)
    await sleep(t(80))
    expect(await handed(r)).toEqual([])
  })
})
