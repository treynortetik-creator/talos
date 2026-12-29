// Restart agent while the agent's bridge is down, through the real relay: the Mac's helper fetches the owner's tap once, says what
// came of it, and the phone hears it. Nothing is held for a Mac that is away, and one restart runs at a time.
import { HELPER_RESTART_TEXT, newUlid } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'

vi.setConfig({ testTimeout: t(20_000) })

const ROUTE = '/bridge/restart'
let r: RealRelay | null = null
afterEach(async () => {
  await r?.stop()
  r = null
})

async function rig() {
  r = await startRealRelay()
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
  return { rel, owner, app, poll, settle, tap }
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

  it('a device revoked between its tap and the helper’s next look is refused', async () => {
    const { rel, owner, poll, tap } = await rig()
    await poll()
    await tap()
    rel.auth.core.setPinned(owner.device.deviceId, false)
    expect(await poll()).toBeNull()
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
