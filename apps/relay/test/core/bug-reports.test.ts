// In-app bug reports against the REAL relay: only a paired, signing device may post; the size, rate and retention limits;
// the webhook is off by default and, when on, signed the Standard Webhooks way; the named event is emitted.
import { createHmac } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type BugReportBodyT, createDeviceKey, type DeviceKey, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pinnedLookup, standardWebhookSignature, sweepBugReports } from '../../src/core/bug-reports.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import type { Logger } from '../../src/services.ts'
import { ORIGIN, startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: 30_000 })

const SECRET_BYTES = Buffer.from('0123456789abcdef0123456789abcdef')
const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`
// a 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let relay: TestRelay | null = null
const closers: Array<() => void> = []
afterEach(async () => {
  for (const c of closers.splice(0)) c()
  await relay?.stop()
  relay = null
})

const report = (over: Partial<BugReportBodyT> = {}): BugReportBodyT => ({
  what_went_wrong: 'The send button did nothing',
  versions: { app: '1.0.0', bridge: '1.0.0', relay: '1.0.0', claude_code: '2.0.0' },
  recent_errors: ['TypeError: x is not a function'],
  logs: 'line one\nline two',
  ...over,
})

async function world(opts: Parameters<typeof startTestRelay>[0] = {}) {
  const r = await startTestRelay(opts)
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

async function signedPost(
  dev: DeviceKey,
  over: Record<string, unknown> = {},
  image: Buffer = PNG,
  rep: BugReportBodyT = report(),
) {
  return signOwnerFrame(
    {
      v: 1,
      type: 'bug.report',
      device_id: dev.deviceId,
      id: newUlid(),
      ts: new Date().toISOString(),
      nonce: newUlid().toLowerCase(),
      report: rep,
      image_type: 'image/png',
      image_b64: image.toString('base64'),
      ...over,
    },
    dev.privateKey,
  )
}

const post = (r: TestRelay, body: unknown, h: Record<string, string>) =>
  fetch(`${r.httpBase}/api/bug-reports`, { method: 'POST', headers: h, body: JSON.stringify(body) })

const rows = (r: TestRelay) =>
  (r.relay.services.db.prepare('select count(*) n from core_bug_reports').get() as { n: number }).n

describe('who may post', () => {
  it('stores a report from a paired device that signed it (201), as encrypted files', async () => {
    const { r, dev } = await world()
    const body = await signedPost(dev)
    const res = await post(r, body, headers(dev.deviceId))
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ ok: true, id: body.id })
    expect(rows(r)).toBe(1)
    const files = readdirSync(join(r.dir, 'bug-reports')).sort()
    expect(files).toEqual([`${body.id}.img.bin`, `${body.id}.json.bin`])
  })

  it('refuses a caller with no session (401) and stores nothing', async () => {
    const { r, dev } = await world()
    const h = { ...headers(dev.deviceId) } as Record<string, string>
    delete h['X-Test-Session']
    const res = await post(r, await signedPost(dev), h)
    expect(res.status).toBe(401)
    expect(rows(r)).toBe(0)
  })

  it('refuses a session whose device the Mac has not pinned (no signature can fix that)', async () => {
    const { r, dev } = await world()
    r.relay.services.db.prepare('update auth_devices set pinned = 0 where id = ?').run(dev.deviceId)
    const res = await post(r, await signedPost(dev), headers(dev.deviceId))
    expect(res.status).toBe(401)
    expect(rows(r)).toBe(0)
  })

  it('refuses an unsigned report and one with a signature from another key (401 bad_signature)', async () => {
    const { r, dev } = await world()
    const other = await createDeviceKey()
    const unsigned = { ...(await signedPost(dev)), osig: 'A'.repeat(86) }
    const res1 = await post(r, unsigned, headers(dev.deviceId))
    expect(res1.status).toBe(401)
    expect(await res1.json()).toEqual({ error: 'bad_signature' })
    const forged = await signedPost({ ...dev, privateKey: other.privateKey })
    expect((await post(r, forged, headers(dev.deviceId))).status).toBe(401)
    const missing = { ...(await signedPost(dev)) } as Record<string, unknown>
    delete missing.osig
    expect((await post(r, missing, headers(dev.deviceId))).status).toBe(400)
    expect(rows(r)).toBe(0)
  })

  it('refuses a body changed after signing, and a report signed for another device', async () => {
    const { r, dev } = await world()
    const signed = await signedPost(dev)
    const edited = { ...signed, report: report({ what_went_wrong: 'something else' }) }
    expect((await post(r, edited, headers(dev.deviceId))).status).toBe(401)
    const other = await createDeviceKey()
    const theirs = await signedPost(other)
    expect((await post(r, theirs, headers(dev.deviceId))).status).toBe(403)
    expect(rows(r)).toBe(0)
  })

  it('refuses a stale timestamp (400) and a repeated nonce (409)', async () => {
    const { r, dev } = await world()
    const stale = await signedPost(dev, { ts: new Date(Date.now() - 10 * 60_000).toISOString() })
    expect((await post(r, stale, headers(dev.deviceId))).status).toBe(400)
    const first = await signedPost(dev, { nonce: 'a'.repeat(24) })
    expect((await post(r, first, headers(dev.deviceId))).status).toBe(201)
    const replay = await signedPost(dev, { nonce: 'a'.repeat(24) })
    expect((await post(r, replay, headers(dev.deviceId))).status).toBe(409)
    expect(rows(r)).toBe(1)
  })
})

describe('retention', () => {
  it('the sweep deletes a report (row and both files) after 90 days and keeps a newer one', async () => {
    const { r, dev } = await world()
    const oldOne = await signedPost(dev)
    const newer = await signedPost(dev)
    expect((await post(r, oldOne, headers(dev.deviceId))).status).toBe(201)
    expect((await post(r, newer, headers(dev.deviceId))).status).toBe(201)
    const DAY = 86_400_000
    const age = r.relay.services.db.prepare('update core_bug_reports set created_at = ? where report_id = ?')
    age.run(Date.now() - 91 * DAY, oldOne.id)
    age.run(Date.now() - 89 * DAY, newer.id)
    const deps = {
      db: r.relay.services.db,
      crypto: r.relay.services.crypto,
      clock: r.relay.services.clock,
      dataDir: r.dir,
    }
    expect(sweepBugReports(deps)).toBe(1)
    expect(rows(r)).toBe(1)
    const dir = join(r.dir, 'bug-reports')
    expect(existsSync(join(dir, `${oldOne.id}.json.bin`))).toBe(false)
    expect(existsSync(join(dir, `${oldOne.id}.img.bin`))).toBe(false)
    expect(existsSync(join(dir, `${newer.id}.json.bin`))).toBe(true)
    expect(existsSync(join(dir, `${newer.id}.img.bin`))).toBe(true)
  })
})

describe('the webhook', () => {
  type Hit = { headers: IncomingMessage['headers']; body: string }
  async function sink(status = 200) {
    const hits: Hit[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        hits.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
        res.statusCode = status
        res.end('ok')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closers.push(() => server.close())
    return { hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook` }
  }
  const syncUrl = async (r: TestRelay, url: string | undefined) => {
    const b = await kit(r).bridge({ autoReply: false, verifyOwner: false }).connect()
    closers.push(() => void b.close())
    b.send({
      type: 'config.sync',
      config: { ...DEFAULT_AGENT_CONFIG, rev: 1, ...(url ? { bug_webhook_url: url } : {}) },
      rev: 1,
    })
    await waitFor(() => r.relay.services.agentConfig()?.rev === 1)
  }

  it('is off by default: no URL, no secret, nothing is sent, and the event says so', async () => {
    const lines: Array<Record<string, unknown>> = []
    const log = capture(lines)
    const s = await sink()
    const { r, dev } = await world({ log })
    expect((await post(r, await signedPost(dev), headers(dev.deviceId))).status).toBe(201)
    await new Promise((res) => setTimeout(res, 150))
    expect(s.hits).toEqual([])
    const ev = lines.find((l) => l.event === 'bug.reported')
    expect(ev).toMatchObject({ webhook: 'off' })
  })

  it('with a URL and a secret sends one call with webhook-id, webhook-timestamp and a correct webhook-signature', async () => {
    const s = await sink()
    const { r, dev } = await world({ env: { BUG_WEBHOOK_SECRET: SECRET } })
    await syncUrl(r, s.url)
    const body = await signedPost(dev)
    expect((await post(r, body, headers(dev.deviceId))).status).toBe(201)
    await waitFor(() => s.hits.length === 1)
    const hit = s.hits[0] as Hit
    const id = hit.headers['webhook-id'] as string
    const ts = hit.headers['webhook-timestamp'] as string
    expect(id).toBe(`msg_${body.id}`)
    expect(ts).toMatch(/^\d{10}$/)
    const expected = `v1,${createHmac('sha256', SECRET_BYTES).update(`${id}.${ts}.${hit.body}`).digest('base64')}`
    expect(hit.headers['webhook-signature']).toBe(expected)
    expect(standardWebhookSignature(SECRET, id, Number(ts), hit.body)).toBe(expected)
    const sent = JSON.parse(hit.body)
    expect(sent.type).toBe('bug.reported')
    expect(sent.data.id).toBe(body.id)
    expect(sent.data.report.what_went_wrong).toBe('The send button did nothing')
    expect(hit.body).not.toContain(body.image_b64) // the picture stays on the relay
  })
})

describe('GET /api/bug-reports/destination: what the reporter says', () => {
  const ask = (r: TestRelay, h: Record<string, string>) =>
    fetch(`${r.httpBase}/api/bug-reports/destination`, { headers: h })
  const syncUrl = async (r: TestRelay, url: string) => {
    const b = await kit(r).bridge({ autoReply: false, verifyOwner: false }).connect()
    closers.push(() => void b.close())
    b.send({ type: 'config.sync', config: { ...DEFAULT_AGENT_CONFIG, rev: 1, bug_webhook_url: url }, rev: 1 })
    await waitFor(() => r.relay.services.agentConfig()?.rev === 1)
  }
  const TEAM = 'https://team-relay.example.com/api/bug-inbox'
  const OWN = 'https://hooks.example.com/t/0123456789abcdefghij'

  it("the host of the owner's address, never the address, when one is set (it wins over the team inbox)", async () => {
    const { r, dev } = await world({ env: { BUG_WEBHOOK_SECRET: SECRET, BUG_TEAM_INBOX_URL: TEAM } })
    await syncUrl(r, OWN)
    const text = await (await ask(r, headers(dev.deviceId))).text()
    expect(JSON.parse(text)).toEqual({ to: 'webhook', host: 'hooks.example.com' })
    expect(text).not.toContain('0123456789abcdefghij')
  })
})

describe('a failed store burns nothing', () => {
  it('a 500 leaves no files and no used nonce, so the same report stores on retry', async () => {
    const { r, dev } = await world()
    const db = r.relay.services.db
    db.exec("create trigger boom before insert on core_bug_reports begin select raise(abort, 'disk'); end")
    const body = await signedPost(dev)
    const bad = await post(r, body, headers(dev.deviceId))
    expect(bad.status).toBe(500)
    expect(existsSync(join(r.dir, 'bug-reports')) ? readdirSync(join(r.dir, 'bug-reports')) : []).toEqual([])
    expect(
      (db.prepare("select count(*) n from core_push_nonces where nonce_key like 'bug:%'").get() as { n: number }).n,
    ).toBe(0)
    db.exec('drop trigger boom')
    expect((await post(r, body, headers(dev.deviceId))).status).toBe(201)
    expect(rows(r)).toBe(1)
  })
})

describe('where the webhook may go', () => {
  it('refuses a name that resolves to a private address when it connects (DNS rebinding)', async () => {
    const res = await new Promise<{ err: Error | null }>((resolve) =>
      pinnedLookup(false)('localhost', {}, (err) => resolve({ err })),
    )
    expect(res.err?.message).toContain('refused')
    const ok = await new Promise<{ err: Error | null }>((resolve) =>
      pinnedLookup(true)('localhost', {}, (err) => resolve({ err })),
    )
    expect(ok.err).toBeNull()
  })
})

describe('the named event', () => {
  it('emits bug.reported with ids and an enum only: no words, no logs, no picture', async () => {
    const lines: Array<Record<string, unknown>> = []
    const { r, dev } = await world({ log: capture(lines) })
    const body = await signedPost(dev)
    expect((await post(r, body, headers(dev.deviceId))).status).toBe(201)
    const ev = lines.filter((l) => l.event === 'bug.reported')
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ report_id: body.id, device_id: dev.deviceId, webhook: 'off' })
    const text = JSON.stringify(ev[0])
    expect(text).not.toContain('send button')
    expect(text).not.toContain('line one')
    expect(text).not.toContain(body.image_b64)
  })
})

function capture(lines: Array<Record<string, unknown>>): Logger {
  const mk = (): Logger => {
    const push = (o: object | string) => {
      if (typeof o === 'object') lines.push(o as Record<string, unknown>)
    }
    return { debug: push, info: push, warn: push, error: push, child: mk }
  }
  return mk()
}
