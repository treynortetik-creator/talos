// Restart agent while the agent's bridge is down, through the real relay: the Mac's helper fetches the owner's tap once, says what
// came of it, and the phone hears it. Nothing is held for a Mac that is away, and one restart runs at a time.
import {
  HELPER_FRESH_MS,
  HELPER_RESTART_TEXT,
  HELPER_TAP_HOLD_MS,
  HELPER_TAP_SETTLE_MS,
  newUlid,
} from '@talos-app/protocol'
import { FakeBridge, realClock, sleep, t } from '@talos-app/testkit'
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
})
