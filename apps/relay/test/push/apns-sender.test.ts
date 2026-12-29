import { buildPushPayload, type PushConfig } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ApnsSender, apnsCollapseId, createApnsSender } from '../../src/core/push-apns.ts'
import type { Logger } from '../../src/services.ts'
import { startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: 20_000 })

const cfg: PushConfig = {
  agent: { name: 'Talos' },
  notifications: { show_thread_names: 'fixed_only' },
  threads: [{ id: 'general', name: 'General', kind: 'fixed' }],
}
const TOKEN = 'a'.repeat(64)
const T2 = 'b'.repeat(64)
const reply = buildPushPayload({ template: 'reply', thread_id: 'general', app_badge: 3 }, cfg)

function recordingLog() {
  const lines: string[] = []
  const rec = (...a: unknown[]) => void lines.push(JSON.stringify(a))
  const log: Logger = { debug: rec, info: rec, warn: rec, error: rec, child: () => log }
  return { log, lines }
}

const open: Array<{ close(): unknown }> = []
afterEach(async () => {
  for (const o of open.splice(0)) await o.close()
})

async function world(opts: { timeoutMs?: number; authority?: (env: 'sandbox' | 'production') => string } = {}) {
  const key = testKey()
  const fake = await startFakeApns(key.publicKey)
  open.push(fake)
  const clock = fakeClock()
  const { log, lines } = recordingLog()
  const sender = createApnsSender({
    collapseKey: 'relay-one',
    config: { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' },
    clock,
    log,
    authority: opts.authority ?? (() => fake.url),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  }) as ApnsSender
  open.push(sender)
  return { key, fake, clock, sender, lines }
}

describe('request shape (real http2, real ES256)', () => {
  it('posts to /3/device/<token> with a valid provider token ', async () => {
    const { fake, sender, clock } = await world()
    const r = await sender.send({ token: TOKEN, env: 'sandbox' }, reply)
    expect(r).toMatchObject({ ok: true, gone: false, status: 200 })
    const q = fake.requests[0]
    expect(q?.token).toBe(TOKEN)
    expect(q?.jwt).toMatchObject({
      ok: true,
      kid: 'KEYID12345',
      iss: 'TEAMID1234',
      iat: Math.floor(clock.now() / 1000),
    })
    expect(q).toMatchObject({
      topic: 'com.example.talos',
      pushType: 'alert',
      priority: '10',
      collapseId: apnsCollapseId('relay-one', 'thread:general'),
    })
    expect(Number(q?.expiration)).toBe(Math.floor(clock.now() / 1000) + 43_200)
  })
})

describe('provider token lifetime (fake clock)', () => {
  it('ExpiredProviderToken after 25 minutes gets exactly one retry on a fresh token', async () => {
    const { fake, sender, clock } = await world()
    await sender.send({ token: TOKEN, env: 'sandbox' }, reply)
    clock.advance(25 * 60_000)
    fake.reply(T2, [{ status: 403, reason: 'ExpiredProviderToken' }, { status: 200 }])
    const r = await sender.send({ token: T2, env: 'sandbox' }, reply)
    expect(r.ok).toBe(true)
    expect(fake.requests.filter((q) => q.token === T2)).toHaveLength(2)
    const [a, b] = fake.requests.filter((q) => q.token === T2)
    expect(a?.bearer).not.toBe(b?.bearer)
  })
})

it.each([
  [410, 'Unregistered', true],
  [503, 'ServiceUnavailable', false],
])('%i %s -> gone=%s', async (status, reason, gone) => {
  const { fake, sender } = await world()
  fake.replyAll({ status, reason })
  const r = await sender.send({ token: TOKEN, env: 'sandbox' }, reply)
  expect(r).toMatchObject({ ok: false, gone, status, reason })
})
it('no key material, provider token, device token or response body in any log line', async () => {
  const { fake, sender, lines, key } = await world()
  fake.replyAll({ status: 400, reason: 'BadDeviceToken' })
  await sender.send({ token: TOKEN, env: 'sandbox' }, reply)
  fake.replyAll({ status: 200 })
  await sender.send({ token: TOKEN, env: 'sandbox' }, reply)
  const all = lines.join('\n')
  const jwt = fake.requests[0]?.bearer.slice(7) as string
  expect(all.length).toBeGreaterThan(0)
  for (const secret of [TOKEN, jwt, jwt.split('.')[2] as string, 'BEGIN', key.p8.split('\n')[1] as string, 'New reply'])
    expect(all).not.toContain(secret)
})
it('a bad key stays private and leaves push off', () => {
  const { log, lines } = recordingLog()
  const s = createApnsSender({
    collapseKey: 'relay-one',
    config: {
      keyId: 'KEYID12345',
      teamId: 'TEAMID1234',
      keyP8: 'SUPER-SECRET-NOT-A-KEY',
      bundleId: 'com.example.talos',
    },
    clock: fakeClock(),
    log,
  })
  expect(s).toBeNull()
  expect(lines.join('')).not.toContain('SUPER-SECRET')
})
