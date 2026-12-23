// A device's "last used" time: written when the device is really in use (an authenticated request, a frame that shows a
// person, a signed notification action), at most once per window, never for another device and never for a revoked one.
// Not written by a socket upgrade or by the relay's own session checks (the real-socket cases are in
// device-last-used-socket.test.ts).
import { afterEach, describe, expect, it } from 'vitest'
import { noteDeviceUse, sessionActive } from '../../src/auth/contract.ts'
import { DEVICE_USE_INTERVAL_MS, DEVICE_USE_RETRY_MS } from '../../src/auth/core.ts'
import { afterEachReset, makeHarness, newDevice } from './helpers.ts'

afterEach(afterEachReset)

type H = Awaited<ReturnType<typeof makeHarness>>

async function phone(h: H, name: string, credentialId = 'cred-1') {
  const d = await newDevice()
  h.state.core.upsertDevice({
    id: d.id as never,
    name,
    pubkeyJwk: d.jwk,
    credentialId,
    binding: 'b',
    codeId: `c-${d.id}`,
  })
  h.state.core.setPinned(d.id, true)
  return { ...d, cookie: h.login(credentialId, d.id) }
}
const lastUsed = (h: H, id: string) => h.state.core.device(id)?.lastUsedAt ?? null
const writes = (h: H) => h.state.core.db.prepare('select total_changes()').pluck().get() as number

describe('last used is written on real device activity', () => {
  it('the session check never stamps; an explicit use does, once per window', async () => {
    const h = await makeHarness()
    const a = await phone(h, 'Phone A')
    const session = {
      sessionId: h.state.core.lookupSession(a.cookie.split('=')[1] as string)?.id as string,
      deviceId: a.id,
    }
    const before = writes(h)
    for (let i = 0; i < 200; i++) expect(sessionActive(session)).toBe(true)
    expect(lastUsed(h, a.id)).toBeNull()
    expect(writes(h)).toBe(before)

    noteDeviceUse(a.id)
    const first = lastUsed(h, a.id)
    expect(first).toBe(h.fake.clock.now())
    const afterFirst = writes(h)
    h.fake.clock.advance(DEVICE_USE_INTERVAL_MS - 1)
    for (let i = 0; i < 50; i++) noteDeviceUse(a.id)
    expect(lastUsed(h, a.id)).toBe(first)
    expect(writes(h)).toBe(afterFirst)
    h.fake.clock.advance(2)
    noteDeviceUse(a.id)
    expect(lastUsed(h, a.id)).toBe(h.fake.clock.now())
    expect(writes(h)).toBe(afterFirst + 1)
    noteDeviceUse(null) // a session with no device is a no-op, not a throw
  })

  it("one device's activity never marks another device as used", async () => {
    const h = await makeHarness()
    const a = await phone(h, 'Phone A')
    const b = await phone(h, 'Phone B')
    await h.app.request('/api/me', { headers: { Cookie: a.cookie } })
    expect(lastUsed(h, a.id)).not.toBeNull()
    expect(lastUsed(h, b.id)).toBeNull()
  })

  it('a failed write is logged once, does not fail the caller, and is retried after the back-off, not on every call', async () => {
    const h = await makeHarness()
    const a = await phone(h, 'Phone A')
    const warns = () => h.fake.logs.filter((l) => l.level === 'warn' && l.msg === 'could not record device use').length
    h.state.core.db.exec('alter table auth_devices rename to auth_devices_away')
    expect(() => h.state.core.noteDeviceUse(a.id)).not.toThrow()
    expect(warns()).toBe(1)
    for (let i = 0; i < 100; i++) h.state.core.noteDeviceUse(a.id) // a busy socket, a broken database
    expect(warns()).toBe(1)
    h.state.core.db.exec('alter table auth_devices_away rename to auth_devices')
    h.state.core.noteDeviceUse(a.id) // inside the back-off: not tried
    expect(lastUsed(h, a.id)).toBeNull()
    h.fake.clock.advance(DEVICE_USE_RETRY_MS)
    h.state.core.noteDeviceUse(a.id) // not "already done": it writes now
    expect(lastUsed(h, a.id)).toBe(h.fake.clock.now())
  })
})
