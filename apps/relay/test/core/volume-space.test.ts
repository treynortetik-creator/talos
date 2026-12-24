// #2327. "Relay storage is nearly full" looks at the volume, not at a fixed 800 MB, and an upload never takes the free space
// the database needs (507 with a sentence the owner can act on).
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type DiskSpace, hasRoomFor, readDiskSpace, UPLOAD_RESERVE_BYTES } from '../../src/core/volume.ts'
import { listSnapshots, takeSnapshot } from '../../src/snapshot.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch, kit } from './helpers.ts'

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

  it("a relay on a Mac: the Mac's own 1 TB disk with 140 GB free gives neither, one with 1 GB free gives both", async () => {
    const { clock, vol, pushes, row } = await world({ disk: { free: 140 * GB, total: 1000 * GB } })
    clock.advance(HOUR)
    expect(pushes()).toBe(0)
    expect(await row()).toBe(false)
    vol.now = { free: GB, total: 1000 * GB }
    clock.advance(HOUR)
    expect(pushes()).toBe(1)
    expect(await row()).toBe(true)
  })

  it('reads a real folder, and says null for one that is not there', () => {
    const s = readDiskSpace(process.cwd())
    expect(s?.total).toBeGreaterThan(0)
    expect(s?.free).toBeLessThanOrEqual(s?.total as number)
    expect(readDiskSpace(join(process.cwd(), 'no-such-folder'))).toBeNull()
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

  it('with room, every copy stays', async () => {
    const { r, clock, names } = await withCopies(() => ({ free: 900 * MB, total: GB }))
    clock.advance(HOUR)
    expect(listSnapshots(r.dir)).toEqual([...names])
    expect(existsSync(join(r.dir, 'snapshots', names[1]))).toBe(true)
  })
})

describe('uploads stop before the database runs out of room', () => {
  const low = { free: UPLOAD_RESERVE_BYTES + 1000, total: GB }
  const body = new Uint8Array(1001).fill(7)
  const MEDIA = '/bridge/media/md_01JBF3V7Q8K2M4N6P8R0S2T4V9'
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

  it('the line itself: what would be left counts, and unknown space refuses nothing', () => {
    expect(hasRoomFor(low, 1000)).toBe(true)
    expect(hasRoomFor(low, 1001)).toBe(false)
    expect(hasRoomFor(null, 50 * MB)).toBe(true)
  })

  it("the app's upload: 507 in plain words, nothing stored, no hourly token spent; a smaller file that fits still goes up", async () => {
    const { r } = await world({ disk: low, env: { MEDIA_UPLOADS_PER_HOUR: '1' } })
    await refusedLow(await send(r, body))
    await refusedLow(await send(r, body))
    expect(readdirSync(join(r.dir, 'media'))).toEqual([])
    expect((await send(r, body.subarray(1))).status).toBe(200)
  })

  it("the Mac's upload is refused the same way, and its frames still go through", async () => {
    const { r } = await world({ disk: low })
    const bridge = await kit(r).bridge({ autoReply: false }).connect()
    await refusedLow(await bridgeFetch(r, 'PUT', MEDIA, body))
    expect(readdirSync(join(r.dir, 'media'))).toEqual([])
    expect((await bridgeFetch(r, 'PUT', MEDIA, body.subarray(1))).status).toBe(200)
    const card = bridge.createCard({ thread_id: 'general', title: 'Send the email' })
    await vi.waitFor(() => expect(r.runtime.store.getCard(card.id)?.state).toBe('pending'))
  })
})
