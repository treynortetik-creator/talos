import { createHash } from 'node:crypto'

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const MEDIA = '/bridge/media/md_0000000000000000000000000A'

import { request } from 'node:http'
import { generateBridgeKey, signBridgeHttp } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { pickClientIp, pickLockoutKey } from '../../src/client-ip.ts'
import { DEFAULT_BODY_CAP } from '../../src/core/body-guard.ts'
import { frameGate, UNVERIFIED_READS_MAX, uploadGate } from '../../src/core/upload-gate.ts'
import { buildApp } from '../../src/routes.ts'
import { afterEachReset } from '../auth/helpers.ts'
import { ORIGIN, type RealRelay, startRealRelay } from './real-relay.ts'

vi.setConfig({ testTimeout: 30_000 })

let r: RealRelay | null = null
afterEach(async () => {
  await r?.stop()
  r = null
  afterEachReset()
})

const MiB = 1024 * 1024
/** Slack for the one chunk in flight plus the stream's own read-ahead. */
const SLACK = 4 * 16 * 1024

/** A request body of `total` bytes that records how many the reader has taken. */
function counting(total: number, chunk = 16 * 1024) {
  let sent = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= total) return c.close()
      const n = Math.min(chunk, total - sent)
      sent += n
      c.enqueue(new Uint8Array(n))
    },
  })
  return { stream, pulled: () => sent }
}

const send = (app: { request: (r: Request) => Response | Promise<Response> }, url: string, init: RequestInit) =>
  app.request(new Request(`http://relay.test${url}`, { ...init, duplex: 'half' } as RequestInit))

const browserHeaders = (ip: string, cookie?: string, extra: Record<string, string> = {}) => ({
  Origin: ORIGIN,
  'X-Talos-CSRF': '1',
  'Content-Type': 'application/json',
  'X-Real-IP': ip,
  ...(cookie ? { Cookie: cookie } : {}),
  ...extra,
})

it('login requests stay under the global body cap', async () => {
  r = await startRealRelay()
  const app = buildApp(r.relay.services)
  const body = counting(16 * MiB)
  const res = await send(app, '/api/auth/login/verify', {
    method: 'POST',
    headers: browserHeaders('198.51.100.1'),
    body: body.stream,
  })
  expect(res.status).toBe(413)
  expect(body.pulled()).toBeLessThanOrEqual(DEFAULT_BODY_CAP + SLACK)
})
it('no session + no content type + a huge body: 401 and the body is not read', async () => {
  r = await startRealRelay()
  const app = buildApp(r.relay.services)
  const body = counting(64 * MiB)
  const res = await send(app, '/api/devices/dv_x/revoke', {
    method: 'POST',
    headers: { 'X-Real-IP': '198.51.100.20' },
    body: body.stream,
  })
  expect(res.status).toBe(401)
  expect(body.pulled()).toBeLessThanOrEqual(SLACK)
})
const put = (app: ReturnType<typeof buildApp>, headers: Record<string, string>, body: BodyInit) =>
  send(app, '/bridge/media/md_00000000000000000000000000', { method: 'PUT', headers, body })

it('no Authorization, an unknown key id, and a stale time are all 401 with the body untouched', async () => {
  r = await startRealRelay()
  const app = buildApp(r.relay.services)
  const stranger = await generateBridgeKey()
  const sign = (key: typeof stranger, ts?: number) =>
    signBridgeHttp({
      privateKey: key.privateKey,
      keyId: key.keyId,
      method: 'PUT',
      pathWithQuery: '/bridge/media/md_00000000000000000000000000',
      body: '',
      ...(ts ? { ts } : {}),
    })
  const stale = Math.floor(Date.now() / 1000) - 3600
  const cases: Array<[string, Record<string, string>]> = [
    ['no header', {}],
    ['garbage header', { authorization: 'TalosBridge nonsense' }],
    ['unknown key id', { authorization: await sign(stranger) }],
    ['stale time', { authorization: await sign(r.bridgeKey, stale) }],
  ]
  for (const [name, headers] of cases) {
    const body = counting(60 * MiB)
    const res = await put(app, { ...headers, 'X-Real-IP': '198.51.100.30' }, body.stream as never)
    expect(res.status, name).toBe(401)
    expect(body.pulled(), name).toBeLessThanOrEqual(SLACK)
  }
})
it('with TRUST_PROXY_HOPS=0 a client-sent X-Real-IP cannot pick its own bucket', async () => {
  r = await startRealRelay({ env: { TRUST_PROXY_HOPS: '0' } })
  const app = buildApp(r.relay.services)
  const seen: number[] = []
  for (let i = 0; i < 12; i++)
    seen.push(
      (
        await send(app, '/api/auth/login/options', {
          method: 'POST',
          headers: browserHeaders(`203.0.113.${i + 1}`),
          body: '{}',
        })
      ).status,
    )
  expect(seen.slice(0, 10).every((s) => s === 200)).toBe(true)
  expect(seen.slice(10).every((s) => s === 429)).toBe(true)
})
const up = (rel: RealRelay, cookie: string, bytes: Uint8Array, extra: Record<string, string> = {}) =>
  fetch(`${rel.httpBase}/api/media`, {
    method: 'POST',
    headers: { Origin: ORIGIN, Cookie: cookie, 'content-type': 'image/png', 'X-Talos-CSRF': '1', ...extra },
    body: bytes as BodyInit,
  })
const png = (n: number) => {
  const b = new Uint8Array(n)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return b
}

it('the hourly count answers rate_limited with Retry-After; refused uploads do not spend it', async () => {
  r = await startRealRelay({ env: { MEDIA_UPLOADS_PER_HOUR: '2' } })
  const o = await r.owner()
  // refused for other reasons first: an empty body and a wrong checksum
  expect((await up(r, o.cookie, new Uint8Array(0))).status).toBe(400)
  expect((await up(r, o.cookie, png(64), { 'x-talos-sha256': '0'.repeat(64) })).status).toBe(400)
  expect((await up(r, o.cookie, png(64))).status).toBe(200)
  expect((await up(r, o.cookie, png(65))).status).toBe(200)
  const over = await up(r, o.cookie, png(66))
  expect(over.status).toBe(429)
  expect(((await over.json()) as { error: string }).error).toBe('rate_limited')
  expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0)
})

it('the daily megabytes answer daily_limit with Retry-After, and leave the hourly count alone', async () => {
  r = await startRealRelay({ env: { MEDIA_UPLOADS_PER_HOUR: '3', MEDIA_DAILY_MAX_MB: '1' } })
  const o = await r.owner()
  expect((await up(r, o.cookie, png(700_000))).status).toBe(200)
  const daily = await up(r, o.cookie, png(700_000))
  expect(daily.status).toBe(429)
  expect(((await daily.json()) as { error: string }).error).toBe('daily_limit')
  expect(Number(daily.headers.get('retry-after'))).toBeGreaterThan(3600)
  // the refused one spent no hourly token: two small ones still fit in the three an hour
  expect((await up(r, o.cookie, png(64))).status).toBe(200)
  expect((await up(r, o.cookie, png(65))).status).toBe(200)
})
it('a signed post whose body stalls is cut with 408 after 15 s and gives its slot back', async () => {
  const clock = fakeClock(new Date().toISOString())
  r = await startRealRelay({ clock })
  const gate = frameGate(r.relay.services)
  const { privateKey, keyId } = r.bridgeKey
  const authorization = await signBridgeHttp({
    privateKey,
    keyId,
    method: 'POST',
    pathWithQuery: '/bridge/post',
    body: '',
    ts: Math.floor(clock.now() / 1000),
  })
  const req = request(`${r.httpBase}/bridge/post`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', 'content-length': '200000' },
  })
  req.on('error', () => undefined)
  const status = new Promise((res) => req.on('response', (m) => res(m.statusCode)))
  req.write(Buffer.alloc(1024, 0x20))
  await vi.waitFor(() => expect(gate.inFlight).toBe(1), { timeout: t(5000) })
  clock.advance(15_000)
  expect(await status).toBe(408)
  await vi.waitFor(() => expect(gate.inFlight).toBe(0), { timeout: t(5000) })
  req.destroy()
})
it('an IPv4 visitor a dual-stack socket reports as ::ffff: keeps a budget and a lockout of its own', () => {
  const input = { hops: 0, ignoreRealIp: false, remote: '::ffff:192.0.2.4', realIp: undefined, xff: undefined }
  expect([pickClientIp(input), pickLockoutKey(input)]).toEqual(['192.0.2.4', '192.0.2.4'])
})
it('a hash the body does not match is refused, and the header cannot be replayed', async () => {
  r = await startRealRelay()
  const app = buildApp(r.relay.services)
  const real = r.bridgeKey
  const signedFor = png(80 * 1024)
  const authorization = await signBridgeHttp({
    privateKey: real.privateKey,
    keyId: real.keyId,
    method: 'PUT',
    pathWithQuery: MEDIA,
    body: signedFor,
  })
  const other = png(80 * 1024)
  other[100] = 7 // a different body under the same signed hash
  const headers = {
    authorization,
    'content-type': 'image/png',
    'x-talos-sha256': sha(signedFor),
    'X-Real-IP': '198.51.100.10',
  }
  const gate = uploadGate(r.relay.services)
  for (let i = 0; i < UNVERIFIED_READS_MAX; i++) gate.enter(String(i))
  expect((await send(app, MEDIA, { method: 'PUT', headers: { authorization }, body: signedFor })).status).toBe(429)
  expect((await send(app, MEDIA, { method: 'PUT', headers, body: other })).status).toBe(401)
  // the nonce is spent on the proof; the genuine body under the same header is a replay
  expect((await send(app, MEDIA, { method: 'PUT', headers, body: signedFor })).status).toBe(401)
})
it('a host rotating through its /64 spends one sign-in budget, through the real route', async () => {
  r = await startRealRelay()
  const app = buildApp(r.relay.services)
  const login = async (i: number, step = 'options') =>
    send(app, `/api/auth/login/${step}`, {
      method: 'POST',
      headers: browserHeaders(`2001:db8:5:6:${i + 1}::${i + 1}`),
      body: '{}',
    })
  for (let i = 0; i < 10; i++) expect((await login(i)).status).toBe(200)
  expect((await login(10)).status).toBe(429)
  expect((await login(11, 'verify')).status).toBe(429)
})
