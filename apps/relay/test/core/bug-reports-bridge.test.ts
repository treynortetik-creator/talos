// gate-reads: apps/bridge/src/*
// A bug report from the owner's own paired device reaches his own Mac: every report POST /api/bug-reports stores is also
// queued, durably, to this relay's own bridge as a `problem.item` (source 'web', no install), with its picture. Delivered at
// once when the Mac is online, else on its next hello; reports stored before this path existed are queued once at startup.
import { rmSync } from 'node:fs'
import {
  createDeviceKey,
  type DeviceKey,
  newUlid,
  PROBLEMS_FEATURE,
  type ProblemT,
  sha256Hex,
  signOwnerFrame,
} from '@talos-app/protocol'
import type { FakeBridge } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORIGIN, startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: 60_000 })
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let relay: TestRelay | null = null
const bridges: FakeBridge[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close()
  await relay?.stop()
  relay = null
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function world() {
  const r = await startTestRelay()
  relay = r
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  return { r, dev }
}

const headers = (deviceId: string) => ({
  'X-Test-Session': deviceId,
  Origin: ORIGIN,
  'X-Talos-CSRF': '1',
  'content-type': 'application/json',
})

const TEXT = 'The send button did nothing'
const signedPost = (dev: DeviceKey, extra: Record<string, unknown> = {}) =>
  signOwnerFrame(
    {
      v: 1,
      type: 'bug.report',
      device_id: dev.deviceId,
      id: newUlid(),
      ts: new Date().toISOString(),
      nonce: newUlid().toLowerCase(),
      report: {
        what_went_wrong: TEXT,
        expected: 'The message to go',
        versions: { app: '1.0.0', bridge: '1.0.0', relay: '1.0.0', claude_code: '2.0.0' },
        recent_errors: ['TypeError: x is not a function'],
        logs: 'line one\nline two',
        ...extra,
      },
      image_type: 'image/png',
      image_b64: PNG.toString('base64'),
    },
    dev.privateKey,
  )

const send = (r: TestRelay, body: unknown, deviceId: string) =>
  fetch(`${r.httpBase}/api/bug-reports`, { method: 'POST', headers: headers(deviceId), body: JSON.stringify(body) })

const connect = async (r: TestRelay, features: string[]) => {
  const b = await kit(r).bridge({ autoReply: false, verifyOwner: false, features }).connect()
  bridges.push(b)
  return b
}
const items = (b: FakeBridge) =>
  b.notified.filter((f) => f.type === 'problem.item') as unknown as Array<{ id: string; problem: ProblemT }>
const settle = () => new Promise((res) => setTimeout(res, 250))
const deliveryId = (r: TestRelay, id: string) =>
  (
    r.relay.services.db.prepare('select bridge_frame_id f from core_bug_reports where report_id = ?').get(id) as {
      f: string
    }
  ).f
const queuedAt = (r: TestRelay, id: string) =>
  (
    r.relay.services.db.prepare('select bridge_queued_at q from core_bug_reports where report_id = ?').get(id) as {
      q: number | null
    }
  ).q

describe('queued to the relay own bridge', () => {
  it('online with problems/1: the Mac gets the owner problem, id = report id, no install, the picture fetchable', async () => {
    const { r, dev } = await world()
    const mac = await connect(r, [PROBLEMS_FEATURE])
    const body = await signedPost(dev)
    expect((await send(r, body, dev.deviceId)).status).toBe(201)
    await mac.waitNotified('problem.item')
    const [item] = items(mac)
    const p = item?.problem as ProblemT
    expect(item?.id).toBe(deliveryId(r, body.id))
    expect(p).toMatchObject({ id: deliveryId(r, body.id), source: 'web', kind: 'owner', device: 'browser' })
    expect(p.install).toBeUndefined()
    expect(p.attached).toBeUndefined()
    expect(p.message).toContain(TEXT)
    expect(p.steps).toContain(TEXT)
    expect(p.steps).toContain('The message to go')
    const shot = p.screenshot
    expect(shot).toBeDefined()
    const got = await r.relay.services.media.get(shot?.media_id as string)
    expect(got && sha256Hex(got.bytes)).toBe(shot?.sha256)
    expect(Buffer.from(got?.bytes ?? []).equals(PNG)).toBe(true)
    expect(queuedAt(r, body.id)).not.toBeNull()
  })

  it('offline: nothing is sent, then it is delivered once on the next hello with problems/1', async () => {
    const { r, dev } = await world()
    const body = await signedPost(dev)
    expect((await send(r, body, dev.deviceId)).status).toBe(201)
    await settle()
    const mac = await connect(r, [PROBLEMS_FEATURE])
    await mac.waitNotified('problem.item')
    await settle()
    expect(items(mac)).toHaveLength(1)
    expect(items(mac)[0]?.id).toBe(deliveryId(r, body.id))
  })
})
