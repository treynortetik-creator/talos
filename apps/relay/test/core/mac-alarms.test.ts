// The owner hears about a full disk, a lost message, a failed schedule and a Mac that is gone, once each.

import { readdirSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import {
  type AgentConfigT,
  createDeviceKey,
  type HealthBeatT,
  newUlid,
  type ProblemT,
  type PushIntent,
  pushTtlSeconds,
  RELAY_STORAGE_LOW,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { buildCard, type FakeBridge, fakeClock, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNtfySink } from '../../src/core/alerts-ntfy.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { SessionWait } from '../../src/core/session-wait.ts'
import type { Store } from '../../src/core/store.ts'
import { type DiskSpace, UPLOAD_RESERVE_BYTES } from '../../src/core/volume.ts'
import type { Logger } from '../../src/services.ts'
import { listSnapshots, takeSnapshot } from '../../src/snapshot.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, asleep, bridgeFetch, kit, silentBridge } from './helpers.ts'

describe('disk low', () => {
  // D11, relay part: the bridge's beat carries free disk bytes; the watchdog pushes `disk_low` once per episode, holds it
  // through the quiet window, and /api/status still parses for an older web client (no new enum value).
  vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself
  const SUB = { endpoint: 'https://push.example.com/send/disk', keys: { p256dh: 'a', auth: 'b' } }
  const START = '2026-10-31T15:00:00.000Z'

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const beatOf = (free: number | undefined): HealthBeatT => ({
    bridge: { version: '0.4.1', started_at: START },
    mod: { state: 'alive', last_seen: START, expected: true },
    tts: true,
    sqlite: { fts5: true },
    ...(free !== undefined ? { disk_free_bytes: free } : {}),
  })

  async function world(clock: ReturnType<typeof fakeClock>) {
    relay = await startTestRelay({ clock })
    const r = relay
    r.runtime.store.putSub(SUB)
    const k = kit(r)
    const app = await k.connectedApp({ visible: false })
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
      .connect()
    return { r, app, bridge }
  }
  const bodies = (r: TestRelay) => r.transport.sent.map((s) => s.payload.notification.body)
  // the relay takes the beat on a real socket: a ping answered after it means the relay has handled it, before the fake clock moves on
  const beat = async (b: FakeBridge, free: number | undefined) => {
    b.send({ type: 'health.beat', beat: beatOf(free) })
    const nonce = `after-${Math.random().toString(36).slice(2, 10)}`
    b.send({ type: 'ping', nonce })
    await b.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
  }

  describe('D11 disk_low', () => {
    it(
      'under the line: one push with fixed text to /settings/health; not repeated while low',
      async () => {
        const clock = fakeClock(START)
        const { r, bridge } = await world(clock)
        await beat(bridge, 500 * 1024 ** 2)
        await advance(clock, 20_000)
        await waitFor(() => bodies(r).length === 1, 5000, 'disk_low')
        expect(bodies(r)[0]).toBe(`${DEFAULT_AGENT_CONFIG.agent.name}'s Mac disk is nearly full`)
        expect(r.transport.sent[0]?.payload.notification.navigate).toBe('/settings/health')
        expect(JSON.stringify(r.transport.sent[0]?.payload)).not.toContain(String(500 * 1024 ** 2)) // no byte count
        for (let i = 0; i < 4; i++) {
          await beat(bridge, (400 - i) * 1024 ** 2)
          await advance(clock, 60_000)
        }
        await sleep(t(200)) // timing-ok: negative window, from the first push seen and the last beat handled: still one push
        await vi.waitFor(() => expect(bodies(r)).toHaveLength(1), { timeout: t(10_000) })
      },
      t(90_000),
    )
  })
})

describe('held problems', () => {
  // A beta user's bug report is never silently lost while the owner's Mac is behind (Delphi 2026-11-15). A `problem.item` waits
  // for a Mac that lists problems/1 (features.ts problemHeld); the 7-day buffer sweep used to delete it, and its screenshot,
  // with the rest. Now a report the Mac has not taken stays (30 days, 500 reports as the backstop, with a log line), and at day
  // 5 the owner's default thread gets ONE plain line, a system message the relay sends the apps itself.
  vi.setConfig({ testTimeout: t(30_000) })
  const DAY = 86_400_000
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52])

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  function problem(over: Partial<ProblemT> = {}): ProblemT {
    return {
      id: newUlid(),
      source: 'web',
      kind: 'owner',
      fingerprint: 'a'.repeat(32),
      at: new Date().toISOString(),
      name: 'Bug report',
      message: 'the send button does nothing',
      frames: [],
      versions: { app: '1.2.3' },
      device: 'browser',
      routes: ['thread'],
      truncated: false,
      ...over,
    }
  }

  async function world() {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    return { c, r: relay }
  }
  const file = (r: TestRelay, p: ProblemT) =>
    r.runtime.hub.toBridge({ type: 'problem.item', id: p.id, problem: p }, { durable: true })
  const rows = (r: TestRelay) =>
    (
      r.relay.services.db.prepare("select count(*) n from core_events where type = 'problem.item'").get() as {
        n: number
      }
    ).n

  describe('a held bug report outlives the buffer', () => {
    it('8 days with an older Mac: the report and its screenshot are still here, and a newer Mac gets them', async () => {
      const { c, r } = await world()
      const shot = await r.relay.services.media.put({ bytes: PNG, mime: 'image/png', name: 'bug-report.png' })
      const p = problem({ screenshot: shot })
      await file(r, p)
      // an unrelated old media file goes as before
      const other = await r.relay.services.media.put({ bytes: PNG.slice().reverse(), mime: 'image/png', name: 'x.png' })
      c.set(c.now() + 8 * DAY)
      r.runtime.hub.sweep()
      expect(rows(r)).toBe(1)
      expect(r.runtime.store.getMediaRow(shot.media_id)?.evicted).toBeFalsy()
      expect(r.runtime.store.getMediaRow(other.media_id)?.evicted).toBeTruthy()
      // still queued for the Mac (problems.test.ts shows a newer Mac's hello takes a held report)
      const row = r.runtime.store.outboxRow(p.id)
      expect(row?.delivered).toBe(0)
      expect(Number(row?.expires_at)).toBeGreaterThan(c.now())
    })
  })
})

describe('quarantined undelivered', () => {
  // A message whose stored frame no longer opens (quarantined in the outbox) is not waiting for the Mac: it must not drive
  // the day-6 "wake your Mac" push, and the owner is told at the sweep that it was not delivered (#1597).
  vi.setConfig({ testTimeout: t(30_000) })
  const DAY = 86_400_000
  const SUB = { endpoint: 'https://push.example.com/send/q', keys: { p256dh: 'a', auth: 'b' } }
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('a quarantined owner message', () => {
    it('does not drive the day-6 warning and is reported not_delivered at the sweep', async () => {
      const c = fakeClock(new Date().toISOString())
      relay = await startTestRelay({ clock: c })
      relay.runtime.store.putSub(SUB)
      const k = kit(relay)
      const a = await k.connectedApp({ visible: false })
      const b = await silentBridge(relay, relay.bridgeKey)
      const sent = await a.sendMessage('general', 'quarantine me')
      await b.reaches('message', sent.id, 1)
      const db = relay.runtime.store.db
      const row = db
        .prepare('select e.seq, e.body from core_events e join core_outbox o on o.seq = e.seq where o.frame_id = ?')
        .get(sent.id) as { seq: number; body: Buffer }
      const bad = Buffer.from(row.body)
      bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 0xff
      db.prepare('update core_events set body = ? where seq = ?').run(bad, row.seq)
      await advance(c, 5_000, 1_000)
      const q = db.prepare('select quarantined_at from core_outbox where frame_id = ?').get(sent.id) as {
        quarantined_at: number | null
      }
      expect(q.quarantined_at).not.toBeNull()
      const cm = db.prepare("select key from core_dedup where seq = ? and key glob 'cm:*'").get(row.seq) as {
        key: string
      }
      c.set(c.now() + 6 * DAY + 3_600_000)
      relay.runtime.hub.sweep()
      await sleep(t(200))
      const warned = relay.transport.sent
        .map((s) => s.payload.notification.body)
        .filter((x) => x.includes('Your messages have not reached'))
      expect(warned).toHaveLength(0)
      // the sweep at the end of the buffer reports it
      c.set(c.now() + 2 * DAY)
      relay.runtime.hub.sweep()
      await sleep(t(200))
      expect(relay.runtime.store.seen(`nd:${sent.id}`)).toBeDefined()
      expect(relay.runtime.store.getMeta(cm.key.slice(3)).receipt).toBe('not_delivered')
    })
  })
})

describe('schedule alert restart', () => {
  // A scheduler failure alert held through quiet hours survives a relay restart on the same data directory.
  vi.setConfig({ testTimeout: t(30_000) })

  const health = () => ({
    state: 'ok',
    adapter: { id: 'fake', version: null, api: null },
    tz: 'UTC',
    host_label: 'Example Mac',
    session_runner: 'talos',
    paused_all: false,
    headless: 'ok',
    tick_age_s: 1,
    issues: [],
    checked_at: new Date().toISOString(),
  })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('delivers a held schedule failure after reopening the relay volume', async () => {
    const clock = fakeClock('2026-10-28T23:00:00.000Z')
    const r = await startTestRelay({ clock })
    relay = r
    r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/9', keys: { p256dh: 'a', auth: 'b' } })
    const bridge = await kit(r).bridge({ autoReply: false }).connect()
    bridge.send({
      type: 'config.sync',
      rev: 1,
      config: { ...DEFAULT_AGENT_CONFIG, rev: 1, timezone: 'UTC', quiet_window: { start: '22:00', end: '07:00' } },
    })
    await waitFor(() => r.runtime.hub.agentConfig()?.rev === 1, 3000, 'config applied')
    const key = 'job-1:2026-10-28'
    bridge.send({
      type: 'schedule.status',
      health: health(),
      changed: [],
      removed: [],
      alert: { kind: 'job_failed', key },
    })
    await waitFor(() => r.runtime.store.seenAt(`sa:job_failed:${key}`) !== undefined, 3000, 'failure recorded')
    const failures = (x: TestRelay) =>
      x.transport.sent.filter((p) => p.payload.notification.body === 'A scheduled job failed')
    expect(failures(r)).toHaveLength(0)
    await bridge.close()
    await r.stopKeepData()
    const next = await startTestRelay({ clock, dir: r.dir, bridgeKey: r.bridgeKey })
    relay = next
    await asleep(clock, 8 * 3_600_000 + 5 * 60_000)
    expect(failures(next)).toHaveLength(1)
  })
})

describe('alerts ntfy', () => {
  // R1-5: the ntfy sink, through the real fetch to a local HTTP server, so header validation is the real one. An agent
  // name outside Latin-1 used to make fetch throw a TypeError on the Title header, and every ntfy alert failed.
  let server: Server | null = null
  afterEach(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()))
    server = null
  })

  async function sink(status: number) {
    const hits: Array<{ headers: IncomingHttpHeaders; body: string }> = []
    server = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (d: string) => {
        body += d
      })
      req.on('end', () => {
        hits.push({ headers: req.headers, body })
        res.statusCode = status
        res.end()
      })
    })
    await new Promise<void>((done) => server?.listen(0, '127.0.0.1', done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/topic`
    return { url, hits }
  }

  function recordingLog() {
    const warns: Array<{ obj: object | string; msg: string }> = []
    const log: Logger = {
      debug() {},
      info() {},
      warn: (obj, msg) => void warns.push({ obj, msg: msg ?? '' }),
      error() {},
      child: () => log,
    }
    return { log, warns }
  }

  /** RFC 2047 encoded-word decoding, as ntfy does for its headers. */
  function decodeWord(v: string): string {
    const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=$/.exec(v)
    return m ? Buffer.from(m[1] ?? '', 'base64').toString('utf8') : v
  }

  describe('ntfy sink (R1-5)', () => {
    it('sends an alert for an agent name outside Latin-1, with the name intact once decoded', async () => {
      const s = await sink(200)
      const { log, warns } = recordingLog()
      const ok = await createNtfySink({ url: s.url, log }).send('Your relay needs a look', 'Ζεύς 🛠')
      expect(ok).toBe(true)
      expect(s.hits).toHaveLength(1)
      const title = String(s.hits[0]?.headers.title)
      expect(title).toMatch(/^=\?UTF-8\?B\?/)
      expect(decodeWord(title)).toBe('Ζεύς 🛠')
      expect(s.hits[0]?.body).toBe('Your relay needs a look')
      expect(warns).toEqual([])
    })
  })
})

describe('health alert retry', () => {
  // The alerts about the Mac reach a phone that was offline or refused at first: they live long enough and are tried again (#2408).
  // Real relay, real watchdog, fake clock.
  vi.setConfig({ testTimeout: t(30_000) })
  const HOUR = 3_600_000
  /** Until when the stub push service refuses. */
  let refuse = 0
  const SUB = { endpoint: 'https://push.example.com/send/week', keys: { p256dh: 'a', auth: 'b' } }
  let relay: TestRelay | null = null
  let apns: FakeApns | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
    await apns?.close()
    apns = null
  })

  async function world(refuseUntil: number, over: Partial<Parameters<typeof startTestRelay>[0]> = {}) {
    refuse = refuseUntil
    const clock = fakeClock('2026-10-29T12:00:00.000Z')
    relay = await startTestRelay({ clock, ...over })
    const r = relay
    r.runtime.store.putSub(SUB)
    const bridge = await kit(r).bridge({ autoReply: false }).connect()
    const tried: Array<{ body: string; at: number; ok: boolean; ttl: number; tag?: string | undefined }> = []
    r.transport.send = async (_s, payload, o) => {
      const ok = clock.now() >= refuse
      tried.push({
        body: payload.notification.body,
        at: clock.now(),
        ok,
        ttl: pushTtlSeconds(payload, o?.secondsLeft),
        tag: payload.notification.tag,
      })
      return { ok, gone: false }
    }
    return { r, clock, bridge, tried }
  }

  /** An iPhone beside the browser, whose push server (a local stand-in) refuses everything. */
  async function refusingPhone() {
    const key = testKey()
    const fake = await startFakeApns(key.publicKey)
    apns = fake
    fake.replyAll({ status: 503, reason: 'ServiceUnavailable' })
    const clock = fakeClock('2026-10-29T12:00:00.000Z')
    const env = {
      APNS_KEY_ID: 'KEYID12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_KEY_P8: key.p8,
      APNS_BUNDLE_ID: 'com.example.talos',
    }
    relay = await startTestRelay({ clock, env, apnsAuthority: () => fake.url })
    const r = relay
    const dev = await createDeviceKey()
    r.relay.services.db
      .prepare(
        'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
      )
      .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
    r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: 'a'.repeat(64), env: 'sandbox' })
    r.runtime.store.putSub(SUB)
    // The clock moves on only when every send has its answer: a jump past the send deadline would turn an accepted push into a refused one.
    const push = r.runtime.push as unknown as { run(...a: unknown[]): Promise<unknown> }
    const run = push.run.bind(push)
    let busy = 0
    push.run = async (...a) => {
      busy++
      try {
        return await run(...a)
      } finally {
        busy--
      }
    }
    const settled = async () => {
      await sleep(5) // timing-ok: lets a send that a timer just started begin
      await waitFor(() => busy === 0, 10_000, 'the answers to every send')
      await sleep(1) // timing-ok: lets the caller write down what it heard
    }
    const minutes = async (n: number, step = 1) => {
      for (let m = 0; m < n; m += step) {
        clock.jump(step * 60_000)
        await settled()
      }
    }
    return { r, clock, fake, minutes, settled }
  }

  describe('the alerts about the Mac', () => {
    it('a browser takes "stopped" and the iPhone does not: the phone is tried until it does, and the browser rings once', async () => {
      const { r, clock, fake, minutes } = await refusingPhone()
      const bridge = await kit(r).bridge({ autoReply: false }).connect()
      await bridge.close()
      await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
      clock.jump(6 * 60_000)
      await waitFor(() => fake.requests.length === 1, 3000, 'first try')
      await minutes(20)
      expect(fake.requests).toHaveLength(5) // after 1, 2, 4 and 8 minutes
      await minutes(5 * 60, 10)
      expect(fake.requests).toHaveLength(10) // then once an hour
      fake.replyAll({ status: 200 })
      await minutes(3 * 24 * 60, 30)
      expect(fake.requests).toHaveLength(11) // taken: told once, then quiet
      expect(r.transport.sent).toHaveLength(1)
    })

    it('a card answered while its push is still owed leaves nothing behind', async () => {
      const { r, clock, minutes, settled } = await refusingPhone()
      const b = await silentBridge(r, r.bridgeKey)
      const at = (ms: number) => new Date(clock.now() + ms).toISOString()
      const card = buildCard({ thread_id: 'general', created_at: at(0), expires_at: at(HOUR) })
      b.send(mkFrame('card.create', { card }))
      await waitFor(() => r.runtime.store.getState(`needs_you_owed:${card.id}`) !== null, 3000, 'the refused push')
      await b.close()
      await settled()
      r.relay.services.db.prepare('delete from core_cards where card_id = ?').run(card.id)
      await minutes(1)
      expect(r.runtime.store.stateKeys('push_took:card:')).toEqual([])
    })

    it('a phone without signal for a flight still gets it: kept longer than an hour, or sent again', async () => {
      const { r, clock, bridge, tried } = await world(0)
      await bridge.close()
      await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'bridge gone')
      clock.jump(6 * 60_000)
      await waitFor(() => tried.length === 1, 3000, 'the push')
      for (let h = 0; h < 6 * 24; h++) {
        clock.jump(HOUR)
        await sleep(5) // timing-ok: as above
      }
      const flightEnd = (tried[0]?.at ?? 0) + 10 * HOUR
      const reach = tried.filter((x) => x.at + x.ttl * 1000 >= flightEnd)
      expect(reach.length, `sent: ${JSON.stringify(tried)}`).toBeGreaterThan(0)
    })
  })
})

describe('volume space', () => {
  // #2327. "Relay storage is nearly full" looks at the volume, not at a fixed 800 MB, and an upload never takes the free space
  // the database needs (507 with a sentence the owner can act on).
  vi.setConfig({ testTimeout: t(30_000) })
  const MB = 1024 * 1024
  const GB = 1024 * MB
  const HOUR = 3_600_000
  let relay: TestRelay | null = null
  afterEach(async () => {
    vi.restoreAllMocks()
    await relay?.stop()
    relay = null
  })

  /** A relay whose own files add up to `ownMb`, on a volume the test can fill. */
  async function world(o: { disk: DiskSpace | null; ownMb?: number; env?: Record<string, string> }) {
    const clock = fakeClock('2026-12-01T12:00:00.000Z')
    const vol = { now: o.disk }
    relay = await startTestRelay({ clock, disk: () => vol.now, ...(o.env ? { env: o.env } : {}) })
    const r = relay
    if (o.ownMb)
      r.runtime.store.putMediaRow({
        media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4V9',
        mime: 'image/png',
        name: 'x.png',
        size: o.ownMb * MB,
        sha256: 'a'.repeat(64),
        kind: 'image',
        origin: 'app',
        duration_ms: null,
      })
    const notify = vi.spyOn(r.runtime.push, 'notify')
    const pushes = () => notify.mock.calls.filter(([i]) => i.template === 'storage_full').length
    const row = async () => {
      const res = await fetch(`${r.httpBase}/api/status`, { headers: r.appHeaders })
      return ((await res.json()) as { relay_problems: string[] }).relay_problems.includes('storage_full')
    }
    return { r, clock, vol, pushes, row }
  }

  describe('the "nearly full" warning', () => {
    it('a nearly full volume gives both, the push once a day, whatever the relay itself holds', async () => {
      const { clock, vol, pushes, row } = await world({ disk: { free: 900 * MB, total: GB } })
      clock.advance(HOUR)
      expect(pushes()).toBe(0)
      vol.now = { free: 100 * MB, total: GB }
      clock.advance(HOUR)
      expect(pushes()).toBe(1)
      expect(await row()).toBe(true)
      clock.advance(HOUR)
      expect(pushes()).toBe(1)
      clock.jump(25 * HOUR)
      expect(pushes()).toBe(2)
      vol.now = { free: 900 * MB, total: GB }
      expect(await row()).toBe(false)
    })

    it("a file from the Mac that would take the database's space is refused with 507", async () => {
      const { r } = await world({ disk: { free: UPLOAD_RESERVE_BYTES, total: 100 * GB } })
      const put = await bridgeFetch(
        r,
        'PUT',
        '/bridge/media/md_01JBF3V7Q8K2M4N6P8R0S2T4V9',
        new Uint8Array(10).fill(65),
      )
      expect(put.status).toBe(507)
    })
  })

  describe('a nearly full volume first gives back the old database copies', () => {
    /** Four copies; the first is from before the last database change, so it is the way back. */
    async function withCopies(diskOf: (copies: number) => DiskSpace) {
      const w = await world({ disk: { free: 900 * MB, total: GB } })
      const { r, clock } = w
      const db = r.runtime.store.db
      db.exec('create table keep_me (body text)')
      db.exec("insert into keep_me values ('a message')")
      const upload = await fetch(`${r.httpBase}/api/media`, {
        method: 'POST',
        headers: { ...r.appHeaders, 'content-type': 'image/jpeg' },
        body: new Uint8Array(1000).fill(7),
      })
      const { media_id } = (await upload.json()) as { media_id: string }
      let n = 0
      const take = () => takeSnapshot(db, r.dir, { version: 'x', now: () => new Date(clock.now() + 1000 * n++) }).name
      const names = [take(), take(), take(), take()] as const
      const first = new Database(join(r.dir, 'snapshots', names[0]))
      first.exec('delete from _migrations where rowid = (select max(rowid) from _migrations)')
      first.close()
      const files = readdirSync(join(r.dir, 'media'))
      Object.defineProperty(w.vol, 'now', { get: () => diskOf(listSnapshots(r.dir).length) })
      /** Nothing but the two spare copies went: not the newest one, not the way back, no message, no file. */
      const onlyTheSpareWent = () => {
        expect(listSnapshots(r.dir)).toEqual([names[0], names[3]])
        expect(db.prepare('select body from keep_me').all()).toEqual([{ body: 'a message' }])
        expect(readdirSync(join(r.dir, 'media'))).toEqual(files)
        expect(r.runtime.media.read(media_id)?.bytes.length).toBe(1000)
        for (const name of [names[0], names[3]]) {
          const copy = new Database(join(r.dir, 'snapshots', name), { readonly: true })
          expect(copy.prepare('select body from keep_me').all()).toEqual([{ body: 'a message' }])
          copy.close()
        }
      }
      return { ...w, names, onlyTheSpareWent }
    }

    it('enough comes free: the owner hears nothing, and the way back, the messages and the files stay', async () => {
      const { clock, pushes, row, onlyTheSpareWent } = await withCopies((n) => ({
        free: n > 2 ? 100 * MB : 300 * MB,
        total: GB,
      }))
      clock.advance(HOUR)
      onlyTheSpareWent()
      expect(pushes()).toBe(0)
      expect(await row()).toBe(false)
    })

    it('not enough comes free: one push, and nothing more is deleted', async () => {
      const { clock, pushes, onlyTheSpareWent } = await withCopies(() => ({ free: 100 * MB, total: GB }))
      clock.advance(HOUR)
      onlyTheSpareWent()
      expect(pushes()).toBe(1)
      clock.jump(25 * HOUR)
      onlyTheSpareWent()
      expect(pushes()).toBe(2)
    })
  })

  describe('uploads stop before the database runs out of room', () => {
    const low = { free: UPLOAD_RESERVE_BYTES + 1000, total: GB }
    const body = new Uint8Array(1001).fill(7)
    const send = (r: TestRelay, bytes: Uint8Array) =>
      fetch(`${r.httpBase}/api/media`, {
        method: 'POST',
        headers: { ...r.appHeaders, 'content-type': 'image/jpeg' },
        body: bytes as BodyInit,
      })
    const refusedLow = async (res: Response) => {
      expect(res.status).toBe(507)
      expect(await res.json()).toEqual(RELAY_STORAGE_LOW)
    }

    it("the app's upload: 507 in plain words, nothing stored, no hourly token spent; a smaller file that fits still goes up", async () => {
      const { r } = await world({ disk: low, env: { MEDIA_UPLOADS_PER_HOUR: '1' } })
      await refusedLow(await send(r, body))
      await refusedLow(await send(r, body))
      expect(readdirSync(join(r.dir, 'media'))).toEqual([])
      expect((await send(r, body.subarray(1))).status).toBe(200)
    })
  })
})

describe('outbox quarantine', () => {
  // One outbox row whose stored frame fails authentication must not stop the resend loop: it is quarantined (kept, skipped,
  // logged once) and the rows around it still go out. And the loop re-arms itself even when a pass throws for any reason.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const START = '2031-06-02T10:00:00.000Z'

  type Line = { obj: unknown; msg: string | undefined }
  function recordingLog(): Logger & { errors: Line[]; infos: Line[] } {
    const errors: Line[] = []
    const infos: Line[] = []
    const log = {
      errors,
      infos,
      debug() {},
      info(obj: object | string, msg?: string) {
        infos.push({ obj, msg })
      },
      warn() {},
      error(obj: object | string, msg?: string) {
        errors.push({ obj, msg })
      },
      child: () => log,
    }
    return log
  }

  describe('outbox resend with an unreadable row', () => {
    it('a corrupted row between two good rows: both good rows are resent, the bad one is quarantined and logged once', async () => {
      const c = fakeClock(START)
      const log = recordingLog()
      relay = await startTestRelay({ clock: c, log })
      const k = kit(relay)
      const a = await k.connectedApp()
      const b = await silentBridge(relay, relay.bridgeKey)
      const first = await a.sendMessage('general', 'first')
      const middle = await a.sendMessage('general', 'middle')
      const last = await a.sendMessage('general', 'last')
      for (const m of [first, middle, last]) await b.reaches('message', m.id, 1)

      // Flip one byte of the middle frame's sealed body: it no longer authenticates.
      const db = relay.runtime.store.db
      const row = db
        .prepare('select e.seq, e.body from core_events e join core_outbox o on o.seq = e.seq where o.frame_id = ?')
        .get(middle.id) as { seq: number; body: Buffer }
      expect(row).toBeDefined()
      const bad = Buffer.from(row.body)
      bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 0xff
      db.prepare('update core_events set body = ? where seq = ?').run(bad, row.seq)

      await advance(c, 5_000, 1_000)
      await b.reaches('message', first.id, 2)
      await b.reaches('message', last.id, 2)
      await b.sync()
      expect(b.count('message', middle.id)).toBe(1)
      const q = db.prepare('select quarantined_at from core_outbox where frame_id = ?').get(middle.id) as {
        quarantined_at: number | null
      }
      expect(q.quarantined_at).not.toBeNull() // kept, set aside
      const lines = () => log.errors.filter((e) => e.msg === 'outbox frame unreadable; quarantined')
      expect(lines()).toHaveLength(1)
      expect(lines()[0]?.obj).toEqual({ frame: middle.id, err: expect.any(String) })
      expect(JSON.stringify(lines()[0]?.obj)).not.toContain('middle')

      // The loop is alive: the next timed resend still reaches the good rows, and the bad row is not logged again.
      await advance(c, 30_000, 1_000)
      await b.reaches('message', first.id, 3)
      await b.reaches('message', last.id, 3)
      await b.sync()
      expect(b.count('message', middle.id)).toBe(1)
      expect(lines()).toHaveLength(1)

      // A bridge hello (outboxAll) skips it too instead of throwing.
      const b2 = await silentBridge(relay, relay.bridgeKey)
      await b2.reaches('message', first.id, 1)
      await b2.reaches('message', last.id, 1)
      await b2.sync()
      expect(b2.count('message', middle.id)).toBe(0)
    })
  })
})

describe('sweep one now', () => {
  vi.setConfig({ testTimeout: t(30_000) })
  const DAY = 86_400_000
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('a message whose 7 days end between the report pass and the retention delete still gets its not_delivered receipt (#1613)', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const r = relay
    const app = await kit(r).connectedApp({ visible: false })
    const sent = await app.sendMessage('general', 'are you there')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    const store = r.runtime.store
    const created = store.outboxRow(String(sent.id))!.created_at
    c.set(created + 7 * DAY - 5)
    const hub = r.runtime.hub as unknown as { warnDeadMac: () => void }
    const orig = hub.warnDeadMac.bind(hub)
    hub.warnDeadMac = () => {
      orig()
      c.set(c.now() + 10)
    }
    r.runtime.hub.sweep()
    const row = store.outboxRow(String(sent.id))
    const receipt = store.getMeta(String(sent.client_msg_id)).receipt
    expect({ stillQueued: row !== undefined, receipt }).not.toEqual({ stillQueued: false, receipt: undefined })
  })
})

describe('session wait skew', () => {
  const MIN = 60_000
  const T0 = Date.parse('2026-11-13T17:00:00.000Z')

  async function pushesFor(skewMs: number, waitedMs: number): Promise<PushIntent[]> {
    const clock = fakeClock(new Date(T0).toISOString())
    const state = new Map<string, string>([['mac_clock_skew_ms', String(skewMs)]])
    const store = {
      openCards: () => [],
      getState: (k: string) => state.get(k) ?? null,
      setState: (k: string, v: string) => void state.set(k, v),
      deleteState: (k: string) => void state.delete(k),
      stateKeys: (p: string) => [...state.keys()].filter((k) => k.startsWith(p)),
    } as unknown as Store
    const sent: PushIntent[] = []
    const push = {
      async notifyCounted(intent: PushIntent) {
        sent.push(intent)
        return { sent: 1, ok: 1, native: { sent: 0, ok: 0 } }
      },
    }
    const cfg = DEFAULT_AGENT_CONFIG as unknown as AgentConfigT
    const w = new SessionWait({ store, clock, log: { error() {}, info() {} } as never, push, config: () => cfg })
    w.start()
    const macNow = new Date(T0 - skewMs).toISOString()
    const since = new Date(T0 - skewMs - waitedMs).toISOString()
    const st = {
      supported: true,
      supervisor_online: true,
      threads: [{ thread_id: 'general', state: 'live', needs_you: { kind: 'trust this folder', since } }],
      governor: { state: 'ok' },
      at: macNow,
    } as unknown as WorkersStatusT
    w.update(st)
    await w.tick()
    w.stop()
    return sent
  }

  it('a Mac 15 minutes slow: a wait that has just begun is not pushed as 10 minutes old (#1614)', async () => {
    expect(await pushesFor(15 * MIN, 0)).toEqual([])
  })
})
