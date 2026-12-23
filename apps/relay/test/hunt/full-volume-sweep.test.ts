// #2327. A full volume: the retention sweep's database transaction needs free space, so the expired files go BEFORE it. A
// failed transaction must not keep them, nor skip the other sweeps and the "nearly full" push. Never a file a queued frame needs.
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from '../core/harness.ts'

vi.setConfig({ testTimeout: t(30_000) })
const DAY = 86_400_000
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52])
let relay: TestRelay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await relay?.stop()
  relay = null
})

/** The error a full volume gives a write to `table` (seen for real with a size-limited data folder), until the returned call. */
function full(r: TestRelay, table = 'core_media', op = 'update'): () => void {
  const { db } = r.runtime.store
  db.exec(
    `create temp trigger full_${table} before ${op} on ${table} begin select raise(abort, 'database or disk is full'); end`,
  )
  return () => db.exec(`drop trigger full_${table}`)
}

const files = (r: TestRelay) => readdirSync(join(r.dir, 'media'))
const upload = (r: TestRelay, fill = 7) =>
  fetch(`${r.httpBase}/api/media`, {
    method: 'POST',
    headers: { ...r.appHeaders, 'content-type': 'image/jpeg' },
    body: new Uint8Array(2 * 1024 * 1024).fill(fill),
  })

async function world(env: Record<string, string> = {}) {
  const clock = fakeClock('2026-12-01T12:00:00.000Z')
  relay = await startTestRelay({ clock, env })
  const r = relay
  const up = await upload(r)
  expect(up.status).toBe(200)
  const { media_id } = (await up.json()) as { media_id: string }
  expect(files(r)).toHaveLength(1)
  /** Eight days pass, then one hourly sweep. */
  const day8 = () => {
    clock.set(clock.now() + 8 * DAY)
    clock.advance(0)
  }
  return { clock, r, media_id, day8 }
}

describe('expired uploads on a full volume', () => {
  it('volume full: the hourly sweep on day 8 still removes the expired upload, which is what makes room', async () => {
    const { r, day8, media_id, clock } = await world()
    const freed = full(r)
    day8()
    expect(files(r)).toEqual([])
    // the row could not be marked; the app still hears "gone, ask the Mac", as for any expired file
    expect(r.runtime.store.getMediaRow(media_id)?.evicted).toBe(0)
    const got = await fetch(`${r.httpBase}/media/${media_id}`, { headers: r.appHeaders })
    expect(got.status).toBe(410)
    expect(await got.json()).toEqual({ error: 'gone', rehydrate: true })
    // the next sweep, with room again, catches the row up
    freed()
    clock.advance(3_600_000)
    expect(r.runtime.store.getMediaRow(media_id)?.evicted).toBe(1)
  })

  it('one file that cannot be deleted stops neither the others nor the database clean-up', async () => {
    const { r, media_id } = await world()
    expect((await upload(r, 8)).status).toBe(200)
    // a folder where the file should be: rm refuses it
    const stuck = join(r.dir, 'media', files(r).find((f) => f.startsWith(media_id)) as string)
    rmSync(stuck)
    mkdirSync(stuck)
    const clock = r.relay.services.clock as ReturnType<typeof fakeClock>
    clock.set(clock.now() + 8 * DAY)
    r.runtime.hub.sweep()
    expect(files(r).filter((f) => !f.startsWith(media_id))).toEqual([])
    expect(r.runtime.store.getMediaRow(media_id)?.evicted).toBe(1)
  })
})

describe('a file a queued bug report needs', () => {
  const report = async (r: TestRelay) => {
    const shot = await r.relay.services.media.put({ bytes: PNG, mime: 'image/png', name: 'bug-report.png' })
    const id = newUlid()
    const problem = {
      id,
      source: 'web',
      kind: 'owner',
      fingerprint: 'a'.repeat(32),
      at: new Date(r.relay.services.clock.now()).toISOString(),
      name: 'Bug report',
      message: 'the send button does nothing',
      frames: [],
      versions: {},
      device: 'browser',
      routes: [],
      truncated: false,
      screenshot: shot,
    }
    await r.runtime.hub.toBridge({ type: 'problem.item', id, problem }, { durable: true })
    return { id, shot }
  }

  it('the picture of a report the Mac has not filed stays, volume full or not', async () => {
    const { r, day8 } = await world()
    const { shot } = await report(r)
    const freed = full(r)
    day8()
    expect(files(r)).toEqual([expect.stringMatching(new RegExp(`^${shot.media_id}`))])
    freed()
    r.runtime.hub.sweep()
    expect(files(r)).toHaveLength(1)
  })
})

describe('a failed database sweep does not skip the rest', () => {
  it('the bug-report and page sweeps, and the "nearly full" push, still run', async () => {
    const { r, day8 } = await world({ VOLUME_SOFT_CAP_MB: '1' })
    const { db } = r.runtime.store
    db.prepare(
      'insert into core_bug_reports (report_id, device_id, created_at, image_type, image_bytes, json_bytes) values (?, ?, 0, ?, ?, ?)',
    ).run(newUlid(), 'd', 'image/png', 2 * 1024 * 1024, 1)
    db.prepare(
      "insert into core_pages (page_id, title, thread_id, created_at, updated_at, current_hash) values ('pg_01JBF3V7Q8K2M4N6P8R0S2T4V9', 'x', 'general', 0, 0, 'h')",
    ).run()
    db.prepare(
      "insert into core_page_shares (page_id, scope, emails, shared_at, expires_at) values ('pg_01JBF3V7Q8K2M4N6P8R0S2T4V9', 'org', '[]', 0, 1)",
    ).run()
    const notify = vi.spyOn(r.runtime.push, 'notify')
    full(r)
    day8()
    const n = (table: string) => (db.prepare(`select count(*) n from ${table}`).get() as { n: number }).n
    expect(n('core_bug_reports')).toBe(0)
    expect(n('core_page_shares')).toBe(0)
    expect(notify.mock.calls.filter(([i]) => i.template === 'storage_full')).toHaveLength(1)
  })
})
