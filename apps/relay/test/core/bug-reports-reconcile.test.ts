// An own-device bug report is never silently lost on its way to the owner's Mac. The relay keeps a
// report until the Mac has FILED it (`consumed`), not merely taken it (`delivered`): a taken-but-unfiled report is sent again
// and kept past the buffer; one whose queue entry expired or was swept is queued again by the reconcile (at startup and every
// few minutes); the queue entry and its mark are one transaction; an operator can queue one report again over the signed
// bridge API. Deterministic: a fake clock, no wall-clock waits.
import {
  createDeviceKey,
  type DeviceKey,
  newUlid,
  PROBLEMS_FEATURE,
  type ProblemT,
  signBridgeHttp,
  signOwnerFrame,
} from '@talos-app/protocol'
import { type FakeBridge, type FakeClock, fakeClock, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { backfillOwnReports, requeueBugReport } from '../../src/core/bug-reports.ts'
import { ORIGIN, startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit } from './helpers.ts'

vi.setConfig({ testTimeout: 60_000 })

const DAY = 86_400_000
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let relay: TestRelay | null = null
const bridges: FakeBridge[] = []
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close()
  await relay?.stop()
  relay = null
  vi.restoreAllMocks()
})

async function world() {
  const c: FakeClock = fakeClock(new Date().toISOString())
  const r = await startTestRelay({ clock: c })
  relay = r
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', c.now())
  return { c, r, dev }
}

const signedPost = (dev: DeviceKey, c: FakeClock, id: string = newUlid()) =>
  signOwnerFrame(
    {
      v: 1,
      type: 'bug.report',
      device_id: dev.deviceId,
      id,
      ts: new Date(c.now()).toISOString(),
      nonce: newUlid().toLowerCase(),
      report: {
        what_went_wrong: 'The send button did nothing',
        expected: 'The message to go',
        versions: { app: '1.0.0', bridge: '1.0.0', relay: '1.0.0', claude_code: '2.0.0' },
        recent_errors: [],
        logs: 'line one',
      },
      image_type: 'image/png',
      image_b64: PNG.toString('base64'),
    },
    dev.privateKey,
  )

const send = (r: TestRelay, body: unknown, deviceId: string) =>
  fetch(`${r.httpBase}/api/bug-reports`, {
    method: 'POST',
    headers: {
      'X-Test-Session': deviceId,
      Origin: ORIGIN,
      'X-Talos-CSRF': '1',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })

/** A Mac that takes frames (acks `delivered`) and pushes them into Claude only when the test says so. */
async function mac(r: TestRelay, consume: 'manual' | 'auto' = 'manual') {
  const b = await kit(r)
    .bridge({ autoReply: false, verifyOwner: false, features: [PROBLEMS_FEATURE], consume })
    .connect()
  bridges.push(b)
  return b
}
const got = (b: FakeBridge) => b.rec.of('problem.item', 'in') as unknown as Array<{ id: string; problem: ProblemT }>
/** The id the report was queued under (frame id and problem id): random, made by the relay. */
const delivery = (r: TestRelay, id: string) =>
  (
    r.relay.services.db.prepare('select bridge_frame_id f from core_bug_reports where report_id = ?').get(id) as {
      f: string
    }
  ).f
const col = (r: TestRelay, name: 'bridge_queued_at' | 'bridge_consumed_at', id: string) =>
  (
    r.relay.services.db.prepare(`select ${name} v from core_bug_reports where report_id = ?`).get(id) as {
      v: number | null
    }
  ).v
const events = (r: TestRelay) =>
  (
    r.relay.services.db.prepare("select count(*) n from core_events where type = 'problem.item'").get() as {
      n: number
    }
  ).n
const outbox = (r: TestRelay) =>
  (
    r.relay.services.db.prepare("select count(*) n from core_outbox where type = 'problem.item'").get() as {
      n: number
    }
  ).n

/** The relay has heard the Mac's `delivered` for the report (the frame arriving is not enough: the ack is still on its way). */
const taken = (r: TestRelay, id: string) =>
  waitFor(() => r.runtime.store.outboxRow(delivery(r, id))?.delivered === 1, 10_000, 'the delivered ack')

async function post(r: TestRelay, dev: DeviceKey, c: FakeClock) {
  const body = await signedPost(dev, c)
  expect((await send(r, body, dev.deviceId)).status).toBe(201)
  return body
}

describe('a report the Mac took but has not filed is not forgotten', () => {
  it('is sent again on the relay timer until the Mac says consumed, then never again', async () => {
    const { c, r, dev } = await world()
    const m = await mac(r)
    const body = await post(r, dev, c)
    await waitFor(() => got(m).length === 1, 10_000, 'the first delivery')
    await taken(r, body.id)
    // the Mac acked `delivered` and filed nothing (its disk write failed): the relay must try again on its own
    await advance(c, 130_000, 10_000)
    await waitFor(() => got(m).length >= 2, 10_000, 'a timed resend of a taken report')
    expect(col(r, 'bridge_consumed_at', body.id)).toBeNull()
    m.consume(delivery(r, body.id)) // now it is filed
    await waitFor(() => col(r, 'bridge_consumed_at', body.id) !== null, 10_000, 'the consumed mark')
    expect(r.runtime.store.outboxRow(delivery(r, body.id))).toBeUndefined()
    const seen = got(m).length
    await advance(c, 600_000, 10_000)
    expect(got(m)).toHaveLength(seen)
  })

  it('stays in the relay past the 7-day buffer while the Mac has taken but not filed it', async () => {
    const { c, r, dev } = await world()
    const m = await mac(r)
    const body = await post(r, dev, c)
    await waitFor(() => got(m).length === 1, 10_000, 'the first delivery')
    await taken(r, body.id)
    c.set(c.now() + 8 * DAY)
    r.runtime.hub.sweep()
    expect(events(r)).toBe(1)
    expect(r.runtime.store.outboxRow(delivery(r, body.id))?.delivered).toBe(1)
    const shot = got(m)[0]?.problem.screenshot
    expect(shot && r.runtime.store.getMediaRow(shot.media_id)?.evicted).toBeFalsy()
  })
})

describe('a queue entry that expired does not stay "queued" for good', () => {
  it('the swept entry is queued again by the reconcile, and the Mac files it once', async () => {
    const { c, r, dev } = await world()
    const body = await post(r, dev, c) // the Mac is offline: queued, not delivered
    expect(col(r, 'bridge_queued_at', body.id)).not.toBeNull()
    c.set(c.now() + 31 * DAY) // past the 30-day hold: the sweep drops the event and its queue entry
    r.runtime.hub.sweep()
    expect(events(r)).toBe(0)
    expect(outbox(r)).toBe(0)
    expect(await backfillOwnReports(r.relay.services)).toBe(1)
    expect(events(r)).toBe(1)
    const m = await mac(r)
    await waitFor(() => got(m).length === 1, 10_000, 'the report after the Mac came back')
    expect(got(m)[0]?.problem.id).toBe(delivery(r, body.id))
    m.consume(delivery(r, body.id))
    await waitFor(() => col(r, 'bridge_consumed_at', body.id) !== null, 10_000, 'the consumed mark')
    expect(await backfillOwnReports(r.relay.services)).toBe(0) // filed: nothing more is ever sent
    expect(got(m)).toHaveLength(1)
  })
})

describe('a queue failure after the store is retried without a restart', () => {
  it('the periodic reconcile queues the report, with no restart', async () => {
    const { c, r, dev } = await world()
    const m = await mac(r, 'auto')
    const spy = vi.spyOn(r.runtime.hub, 'toBridge').mockRejectedValueOnce(new Error('disk'))
    const body = await post(r, dev, c)
    expect(col(r, 'bridge_queued_at', body.id)).toBeNull()
    spy.mockRestore()
    await advance(c, 6 * 60_000, 20_000)
    await waitFor(() => got(m).length === 1, 10_000, 'the report from the timed reconcile')
    expect(col(r, 'bridge_queued_at', body.id)).not.toBeNull()
  })
})

describe('the queue entry and its mark are one transaction', () => {
  it('a failed mark leaves no frame behind; the next reconcile queues it once', async () => {
    const { c, r, dev } = await world()
    const db = r.relay.services.db
    db.exec(
      "create trigger boom before update of bridge_queued_at on core_bug_reports begin select raise(abort, 'boom'); end",
    )
    const body = await post(r, dev, c)
    expect(events(r)).toBe(0)
    expect(outbox(r)).toBe(0)
    expect(col(r, 'bridge_queued_at', body.id)).toBeNull()
    db.exec('drop trigger boom')
    expect(await backfillOwnReports(r.relay.services)).toBe(1)
    expect(events(r)).toBe(1)
  })
})

describe('requeue one report over the signed bridge API', () => {
  const call = async (r: TestRelay, id: string, signed = true) => {
    const path = `/bridge/bug-reports/${id}/requeue`
    const authorization = await signBridgeHttp({
      privateKey: r.bridgeKey.privateKey,
      keyId: r.bridgeKey.keyId,
      method: 'POST',
      pathWithQuery: path,
      body: '{}',
    })
    return fetch(`${r.httpBase}${path}`, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json', ...(signed ? { authorization } : {}) },
    })
  }

  it('refuses an unsigned call and an unknown report', async () => {
    const { c, r, dev } = await world()
    const body = await post(r, dev, c)
    expect((await call(r, body.id, false)).status).toBe(401)
    expect((await call(r, newUlid())).status).toBe(404)
    expect((await call(r, 'not-an-id')).status).toBe(404)
  })
})

/** What a signed-in device can post to /api/problems. */
const posted = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  source: 'web',
  kind: 'owner',
  fingerprint: 'a'.repeat(32),
  at: new Date().toISOString(),
  name: 'bug report',
  message: 'text a device chose',
  frames: [],
  versions: { app: '1.0.0' },
  device: 'browser',
  routes: [],
  steps: 'steps a device chose',
  truncated: false,
  ...over,
})
const sendProblem = (r: TestRelay, body: unknown, deviceId: string) =>
  fetch(`${r.httpBase}/api/problems`, {
    method: 'POST',
    headers: { 'X-Test-Session': deviceId, Origin: ORIGIN, 'X-Talos-CSRF': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('a problem a device posts is never a bug report', () => {
  it('posted under the report id first: the real report is its own frame with its own words, and only its answer marks it filed', async () => {
    const { c, r, dev } = await world()
    const m = await mac(r)
    const body = await signedPost(dev, c)
    // the device knows the report id before the report is stored (the owner's own page made it)
    expect((await sendProblem(r, posted(body.id), dev.deviceId)).status).toBe(202)
    expect((await send(r, body, dev.deviceId)).status).toBe(201)
    await waitFor(() => got(m).length === 2, 10_000, 'both frames')
    const real = got(m).find((f) => f.id !== body.id) as { id: string; problem: ProblemT }
    const fake = got(m).find((f) => f.id === body.id) as { id: string; problem: ProblemT }
    expect(real.problem.message).toBe('The send button did nothing')
    expect(real.problem.id).toBe(delivery(r, body.id)) // not the id the device used: the Mac files the two apart
    expect(fake.problem.message).toBe('text a device chose')
    m.consume(fake.id) // the Mac filed what the device posted
    await waitFor(() => r.runtime.store.outboxRow(fake.id) === undefined, 10_000, 'the posted problem consumed')
    expect(col(r, 'bridge_consumed_at', body.id)).toBeNull() // the report itself is not filed yet
    m.consume(real.id)
    await waitFor(() => col(r, 'bridge_consumed_at', body.id) !== null, 10_000, 'the real report consumed')
  })
})

describe('a problem cannot be posted under a bug report id', () => {
  it('is refused, of any kind, for a report id and for the ids it was queued under; another id is queued', async () => {
    const { c, r, dev } = await world()
    const body = await post(r, dev, c)
    const auto = { kind: 'auto', steps: undefined }
    for (const id of [body.id, delivery(r, body.id)]) {
      expect((await sendProblem(r, posted(id), dev.deviceId)).status).toBe(400)
      expect((await sendProblem(r, posted(id, auto), dev.deviceId)).status).toBe(400)
    }
    expect((await sendProblem(r, posted(newUlid()), dev.deviceId)).status).toBe(202)
    expect((await sendProblem(r, posted(newUlid(), auto), dev.deviceId)).status).toBe(202)
  })
})

describe('a requeue is one transaction', () => {
  it('a filed report is queued again as a new frame, and is unfiled until the Mac answers that frame', async () => {
    const { c, r, dev } = await world()
    const m = await mac(r, 'manual')
    const body = await post(r, dev, c)
    await waitFor(() => got(m).length === 1, 10_000, 'delivered')
    m.consume(delivery(r, body.id))
    await waitFor(() => col(r, 'bridge_consumed_at', body.id) !== null, 10_000, 'filed')
    const first = delivery(r, body.id)
    expect(await requeueBugReport(r.relay.services, body.id)).toBe('queued')
    expect(col(r, 'bridge_consumed_at', body.id)).toBeNull() // filed again is not known yet
    expect(delivery(r, body.id)).not.toBe(first)
    // so a second requeue meets a report that is still on its way
    expect(await requeueBugReport(r.relay.services, body.id)).toBe('already_queued')
    await waitFor(() => got(m).length === 2, 10_000, 'the new frame')
    m.consume(delivery(r, body.id))
    await waitFor(() => col(r, 'bridge_consumed_at', body.id) !== null, 10_000, 'filed again')
  })
})
