// Every route that takes a device-signed frame once (core_push_nonces) must remember the nonce for as long as the frame can
// still pass the freshness check. Both limits are inclusive, so the instant they meet is tested on each route (#1718).
import {
  type ActDeviceCertT,
  APNS_REGISTRATION_SKEW_MS,
  createDeviceKey,
  createPhoneKeys,
  newUlid,
  signActDeviceCert,
  signNativeGrant,
  signNativeGrantRevoke,
  signOwnerFrame,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { actDevice } from '../../src/core/act-device-store.ts'
import { standardWebhookSignature } from '../../src/core/bug-reports.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { bridgeFetch } from '../core/helpers.ts'
import { testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(30_000) })

const SKEW = APNS_REGISTRATION_SKEW_MS
const INBOX_SECRET = `whsec_${Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')}`
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const key = testKey()

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

async function world() {
  const clock = fakeClock(new Date().toISOString())
  const r = await startTestRelay({
    clock,
    env: {
      APNS_KEY_ID: 'KEYID12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_KEY_P8: key.p8,
      APNS_BUNDLE_ID: 'com.example.talos',
      BUG_INBOX_SECRETS: `beta1=${INBOX_SECRET}`,
    },
    apnsAuthority: () => 'http://127.0.0.1:9',
  })
  relay = r
  const dev = await createDeviceKey()
  const db = r.relay.services.db
  db.prepare(
    'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
  ).run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
  const send = (path: string, body: unknown) =>
    fetch(`${r.httpBase}${path}`, {
      method: 'POST',
      headers: {
        'X-Test-Session': dev.deviceId,
        Origin: ORIGIN,
        'X-Talos-CSRF': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  return { r, clock, dev, db, send }
}
type World = Awaited<ReturnType<typeof world>>
type Signed = { path: string; body: unknown; ok: number; undo?: () => void; applied: () => unknown }

const base = (w: World, ts: number) => ({
  v: 1 as const,
  device_id: w.dev.deviceId,
  ts: new Date(ts).toISOString(),
  nonce: `n${newUlid().toLowerCase()}`,
})
const token = (w: World, ts: number, over: Record<string, unknown>) =>
  signOwnerFrame({ ...base(w, ts), type: 'push.apns', ...over }, w.dev.privateKey)

/** One signed frame per route. `undo` puts the state back, so `applied` shows whether the replay changed it. */
const ROUTES: Record<string, (w: World, ts: number) => Promise<Signed>> = {
  'APNs register': async (w, ts) => ({
    path: '/api/push/apns',
    body: await token(w, ts, { op: 'register', token: 'a'.repeat(64), env: 'sandbox' }),
    ok: 204,
    undo: () => w.r.runtime.store.deletePushDeviceByDevice(w.dev.deviceId),
    applied: () => w.r.runtime.store.hasPushDevice(w.dev.deviceId),
  }),
  'APNs unregister': async (w, ts) => ({
    path: '/api/push/apns',
    body: await token(w, ts, { op: 'unregister' }),
    ok: 204,
    undo: () => w.r.runtime.store.putPushDevice({ deviceId: w.dev.deviceId, token: 'b'.repeat(64), env: 'sandbox' }),
    applied: () => !w.r.runtime.store.hasPushDevice(w.dev.deviceId),
  }),
  'notification grant': async (w, ts) => {
    const phone = await createPhoneKeys()
    return {
      path: '/api/push/grant',
      body: await signNativeGrant({
        deviceId: w.dev.deviceId,
        devicePrivateKey: w.dev.privateKey,
        encPub: phone.encPub,
        actPub: phone.actPub,
        nowMs: ts,
      }),
      ok: 204,
      undo: () => w.r.runtime.store.deleteNativeGrant(w.dev.deviceId),
      applied: () => w.r.runtime.store.nativeGrant(w.dev.deviceId) !== null,
    }
  },
  'grant revoke': async (w, ts) => ({
    path: '/api/push/grant',
    body: await signNativeGrantRevoke({ deviceId: w.dev.deviceId, devicePrivateKey: w.dev.privateKey, nowMs: ts }),
    ok: 204,
    undo: () =>
      w.r.runtime.store.putNativeGrant({
        deviceId: w.dev.deviceId,
        encPub: 'e',
        actPub: 'a',
        grantJson: '{}',
        exp: w.clock.now() + 86_400_000,
      }),
    applied: () => w.r.runtime.store.nativeGrant(w.dev.deviceId) === null,
  }),
  'act-device certificate': async (w, ts) => {
    const phone = await createPhoneKeys()
    const body: ActDeviceCertT = await signActDeviceCert({
      deviceId: w.dev.deviceId,
      devicePrivateKey: w.dev.privateKey,
      actPub: phone.actPub,
      nowMs: ts,
    })
    return {
      path: '/api/push/act-device',
      body,
      ok: 204,
      undo: () => w.db.prepare('delete from core_native_act_devices').run(),
      applied: () => actDevice(w.r.runtime.store, w.dev.deviceId) !== null,
    }
  },
  'page share': async (w, ts) => {
    const bytes = new TextEncoder().encode('<!doctype html><title>t</title><p>hi</p>')
    const made = await bridgeFetch(w.r, 'POST', '/bridge/pages?thread_id=trip&title=Rota', bytes, {
      'content-type': 'text/html; charset=utf-8',
      'x-talos-sha256': Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex'),
    })
    expect(made.status).toBe(201)
    const { page_id } = (await made.json()) as { page_id: string }
    return {
      path: `/api/pages/${page_id}/share`,
      body: await signOwnerFrame(
        { ...base(w, ts), type: 'page.share', page_id, scope: 'org', emails: [] },
        w.dev.privateKey,
      ),
      ok: 200,
      undo: () => w.db.prepare('delete from core_page_shares').run(),
      applied: () => (w.db.prepare('select count(*) n from core_page_shares').get() as { n: number }).n === 1,
    }
  },
  'bug report': async (w, ts) => ({
    path: '/api/bug-reports',
    body: await signOwnerFrame(
      {
        ...base(w, ts),
        type: 'bug.report',
        id: newUlid(),
        report: {
          what_went_wrong: 'The send button did nothing',
          versions: { app: '1.0.0', bridge: '1.0.0', relay: '1.0.0', claude_code: '2.0.0' },
          recent_errors: [],
          logs: '',
        },
        image_type: 'image/png',
        image_b64: PNG_B64,
      },
      w.dev.privateKey,
    ),
    ok: 201,
    // while the row exists the same report id is answered 200 before the nonce is looked at
    undo: () => w.db.prepare('delete from core_bug_reports').run(),
    applied: () => (w.db.prepare('select count(*) n from core_bug_reports').get() as { n: number }).n === 1,
  }),
}

describe('a signed frame stays single use up to the last instant it is fresh', () => {
  for (const [name, make] of Object.entries(ROUTES)) {
    it(`${name}: signed two minutes ahead, replayed four minutes later`, async () => {
      const w = await world()
      const f = await make(w, w.clock.now() + SKEW) // the most a phone's clock may run ahead
      expect((await w.send(f.path, f.body)).status).toBe(f.ok)
      expect(f.applied()).toBe(true)
      f.undo?.()
      w.clock.advance(2 * SKEW) // |ts - now| is exactly the limit again: still fresh, so still remembered
      const again = await w.send(f.path, f.body)
      expect({ status: again.status, body: await again.text() }).toEqual({ status: 409, body: '{"error":"replay"}' })
      expect(f.applied()).toBe(false)
      w.clock.advance(1) // from here the timestamp refuses it
      const late = await w.send(f.path, f.body)
      expect({ status: late.status, body: await late.text() }).toEqual({ status: 400, body: '{"error":"stale"}' })
      expect(f.applied()).toBe(false)
    })
  }
})

describe('the shared nonce table', () => {
  it("a bug inbox delivery at that instant does not forget another route's nonce", async () => {
    const w = await world()
    const f = await (ROUTES['APNs register'] as (typeof ROUTES)[string])(w, w.clock.now() + SKEW)
    expect((await w.send(f.path, f.body)).status).toBe(204)
    w.clock.advance(2 * SKEW)
    const text = JSON.stringify({
      type: 'bug.reported',
      timestamp: new Date(w.clock.now()).toISOString(),
      data: {
        id: newUlid(),
        device_id: 'd_abcdefghijklmnopqrst',
        image_bytes: 0,
        report: {
          what_went_wrong: 'x',
          versions: { app: '1.0.0', bridge: '1.0.0', relay: '1.0.0', claude_code: '2.0.0' },
          recent_errors: [],
          logs: '',
        },
      },
    })
    const ts = Math.floor(w.clock.now() / 1000)
    const res = await fetch(`${w.r.httpBase}/api/bug-inbox`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'msg_1',
        'webhook-timestamp': String(ts),
        'webhook-signature': standardWebhookSignature(INBOX_SECRET, 'msg_1', ts, text),
      },
      body: text,
    })
    expect(res.status).toBe(202)
    expect((await w.send(f.path, f.body)).status).toBe(409)
  })

  it('a grant is judged by the time its signature check ended, not the time it began', async () => {
    const w = await world()
    const f = await (ROUTES['notification grant'] as (typeof ROUTES)[string])(w, w.clock.now() + SKEW)
    expect((await w.send(f.path, f.body)).status).toBe(204)
    f.undo?.()
    w.clock.advance(2 * SKEW)
    // while this replay's signature is checked, the clock moves on and another request prunes the table
    const verify = crypto.subtle.verify.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'verify').mockImplementation(async (...a: Parameters<typeof verify>) => {
      const ok = await verify(...a)
      w.clock.set(w.clock.now() + 5)
      w.db.prepare('delete from core_push_nonces where expires_at < ?').run(w.clock.now())
      return ok
    })
    try {
      expect((await w.send(f.path, f.body)).status).toBe(400)
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
    expect(f.applied()).toBe(false)
  })
})
