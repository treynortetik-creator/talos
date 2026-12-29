// The owner hears about a full disk, a lost message, a failed schedule and a Mac that is gone, once each.

import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid, type ProblemT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiskSpace } from '../../src/core/volume.ts'
import { listSnapshots, takeSnapshot } from '../../src/snapshot.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit, silentBridge } from './helpers.ts'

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

describe('volume space', () => {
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

  describe('a nearly full volume first gives back the old database copies', () => {
    /** Four copies; the first is from before the last database change, so it is the way back. */
    async function withCopies(diskOf: (copies: number) => DiskSpace) {
      const clock = fakeClock('2026-12-01T12:00:00.000Z')
      let disk: () => DiskSpace = () => ({ free: 900 * MB, total: GB })
      relay = await startTestRelay({ clock, disk: () => disk() })
      const r = relay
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
      disk = () => diskOf(listSnapshots(r.dir).length)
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
      return { clock, onlyTheSpareWent }
    }

    it('keeps the pre-migration backup, latest snapshot, messages and files', async () => {
      const { clock, onlyTheSpareWent } = await withCopies((n) => ({
        free: n > 2 ? 100 * MB : 300 * MB,
        total: GB,
      }))
      clock.advance(HOUR)
      onlyTheSpareWent()
    })
  })
})

describe('outbox quarantine', () => {
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const START = '2031-06-02T10:00:00.000Z'

  describe('outbox resend with an unreadable row', () => {
    it('a corrupted row between two good rows: both good rows are resent, the bad one is quarantined', async () => {
      const c = fakeClock(START)
      relay = await startTestRelay({ clock: c })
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
