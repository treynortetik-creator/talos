// #1218: the relay accepted device/verify but the browser lost the response. The owner approved on the computer, so the
// session is now pinned and the setup code is spent. Retrying must recognize the pinned device, not say "This link expired".
import { createExtractableDeviceKeyForTests, newEnrollCode } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runEnrollment } from '../../src/features/auth/passkeys.ts'
import { useSession } from '../../src/features/auth/session.ts'
import type { SocketClient } from '../../src/lib/socketClient.ts'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  useSession.setState({ status: 'loading', me: null, offline: false })
})
afterEach(() => vi.unstubAllGlobals())

type Opts = { me?: Record<string, unknown>; meStatus?: number; enrollOptionsStatus?: number }

async function run(verifyStatus: number, pinned: boolean, o: Opts = {}) {
  const key = await createExtractableDeviceKeyForTests()
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url)
      if (url === '/api/me')
        return json(o.meStatus ?? 200, o.me ?? { device_id: key.deviceId, device_pinned: pinned, has_passkey: true })
      if (url === '/api/auth/device/verify') return json(verifyStatus, {})
      if (url === '/api/auth/enroll/options') return json(o.enrollOptionsStatus ?? 404, {})
      return json(404, {})
    }),
  )
  const client = { ensureDevice: async () => key, reconnect: () => {} } as unknown as SocketClient
  const result = await runEnrollment(newEnrollCode(), client).then(
    (r) => (r.alreadyPinned ? 'ok:alreadyPinned' : 'ok'),
    (e: Error & { kind?: string }) => e.name + ':' + e.message,
  )
  return { result, calls }
}

it('neither the setup code nor a key reaches the reason behind Details', async () => {
  vi.stubGlobal('fetch', async () => json(200, { device_pinned: false, has_passkey: true }))
  vi.spyOn(console, 'warn').mockImplementationOnce(() => {})
  const [code, key] = [newEnrollCode(), ['sk', 'ant', 'abcd1234efgh'].join('-')]
  const ensureDevice = async () => Promise.reject(new Error(`Refused ${code} from /enroll#${code} ${key}`))
  const client = { ensureDevice, reconnect: () => {} } as unknown as SocketClient
  const e = await runEnrollment(code, client).catch((e: unknown) => e as { why?: string })
  expect(e).toHaveProperty('why', 'Refused [redacted] from /enroll#[redacted] [redacted]')
})

describe('runEnrollment retry after a lost device/verify response', () => {
  it.each([401, 403, 404, 410])(
    'a spent code (%i) on an already pinned session pairs, flagged alreadyPinned',
    async (status) => {
      expect((await run(status, true)).result).toBe('ok:alreadyPinned')
    },
  )
  it('a spent code on an unpinned session still says the link expired', async () => {
    expect((await run(410, false)).result).toContain('This link expired.')
  })
  it('a session pinned to a DIFFERENT device is not this key paired: the link expired', async () => {
    const r = await run(410, true, { me: { device_id: 'other', device_pinned: true, has_passkey: true } })
    expect(r.result).toContain('This link expired.')
  })
  it('a session with no device id is not this key paired', async () => {
    const r = await run(410, true, { me: { device_pinned: true, has_passkey: true } })
    expect(r.result).toContain('This link expired.')
  })
  it('no key yet (setup options refused 410 while signed out) says expired and never asks /api/me again', async () => {
    const r = await run(410, true, { meStatus: 401, me: {}, enrollOptionsStatus: 410 })
    expect(r.result).toContain('This link expired.')
    expect(r.calls.filter((u) => u === '/api/me')).toHaveLength(1) // the first status check only
  })
})
