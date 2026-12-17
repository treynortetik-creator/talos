// Deleting an archived thread (`deleted_threads` in the config the Mac sends): an owner-signed config.patch that leaves the thread out. The Mac checks again, at that
// moment, that the thread is archived and is not Main, the inbox or the default thread, then clears the history and worker folder it
// kept for it, and nothing else. Failure classes: Trust (signature, who may delete), Deletion (only what Talos owns), Limits.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_THREADS, MAX_THREADS_STORED } from '@talos-app/protocol'
import { FakeApp } from '@talos-app/testkit'
import { slugId } from '../src/tools/thread-setup.ts'
import { quietSince } from '../src/trust.ts'
import { WakeMeStore } from '../src/wake-me/store.ts'
import { WorkerStore } from '../src/worker/store.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

const testHome = () => tempHome('thread-delete-work-')

let h: Harness
afterEach(async () => h?.stop())

const base = {
  notify: 'all',
  kind: 'fixed',
  created_at: '2030-01-01T00:00:00.000Z',
}
const mk = (id: string, order: number, extra: Record<string, unknown> = {}) => ({
  ...base,
  id,
  name: id,
  order,
  archived: false,
  ...extra,
})

const onDisk = () => JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8'))
const ids = () => onDisk().threads.map((t: { id: string }) => t.id)
const errFor = async (id: string) =>
  (await h.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })).message as string
const rows = (thread: string) =>
  (h.bridge.ctx.store.db.query('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?').get(thread) as { n: number }).n

function put(thread: string, id: string) {
  h.bridge.ctx.store.addMessage({
    id,
    thread_id: thread,
    author: 'owner',
    kind: 'text',
    text: `hello ${thread}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2030-01-02T00:00:00.000Z',
  } as never)
}

/** The list with `drop` left out, sent whole as the app does. */
const without = (drop: string[]) => onDisk().threads.filter((t: { id: string }) => !drop.includes(t.id))

async function start() {
  h = await startHarness({
    config: ((c: { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        mk('old', 10, { archived: true }),
        mk('keep_old', 11, { archived: true }),
        mk('live', 12),
      ],
    })) as never,
  })
  await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
}

async function patch(threads: unknown[], extra: Record<string, unknown> = {}) {
  return h.app.sendConfigPatch(onDisk().rev, { threads, ...extra })
}

describe('delete an archived thread', () => {
  test('every config the Mac sends carries deleted_threads, an empty list when none: the signal that this Mac deletes', async () => {
    await start()
    const sync = await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    expect(sync.config.deleted_threads).toEqual([])
    expect(onDisk().deleted_threads).toBeUndefined() // the file itself stays as it was until a thread is deleted
  })

  test('an archived thread is deleted: gone from the config and the sync, its history and worker folder cleared, the others kept', async () => {
    await start()
    put('old', 'm_old_1')
    put('old', 'm_old_2')
    put('keep_old', 'm_keep_1')
    put('live', 'm_live_1')
    const own = join(h.home, 'workers', 'old')
    mkdirSync(own, { recursive: true })
    writeFileSync(join(own, 'mcp.json'), '{}')
    const other = join(h.home, 'workers', 'keep_old')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'mcp.json'), '{}')
    // the thread's working folder is the owner's, outside Talos's own state: it must come through untouched
    const work = join(h.home, 'owners-repo')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'notes.txt'), 'mine')

    const f = await patch(without(['old']))
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    const sync = await h.relay.expectFrame('config.sync', (s) => !s.config.threads.some((t) => t.id === 'old'), {
      direction: 'from_bridge',
    })

    expect(ids()).not.toContain('old')
    expect(sync.config.threads.map((t) => t.id)).not.toContain('old')
    expect(ids()).toEqual(expect.arrayContaining(['keep_old', 'live', 'inbox']))
    expect(rows('old')).toBe(0)
    expect(rows('keep_old')).toBe(1) // another archived thread: nothing freed but its own
    expect(rows('live')).toBe(1)
    expect(existsSync(own)).toBe(false)
    expect(existsSync(other)).toBe(true)
    expect(readFileSync(join(work, 'notes.txt'), 'utf8')).toBe('mine')
  })

  test('a link in the worker folder is removed, never followed into the owner’s files', async () => {
    await start()
    const work = join(h.home, 'owners-repo')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'notes.txt'), 'mine')
    const own = join(h.home, 'workers', 'old')
    mkdirSync(own, { recursive: true })
    const { symlinkSync } = await import('node:fs')
    symlinkSync(work, join(own, 'folder'))
    const f = await patch(without(['old']))
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    expect(existsSync(own)).toBe(false)
    expect(readFileSync(join(work, 'notes.txt'), 'utf8')).toBe('mine')
  })

  test.each([
    ['an active thread', 'live', /archive it first/, {}],
    // another default is named, so it is this rule that refuses (not "the default thread is missing")
    ['Main', 'general', /the inbox and Main stay/, { default_thread: 'live' }],
    ['the inbox', 'inbox', /inbox/, { default_thread: 'live' }],
  ])('%s is refused, in words, and nothing changes', async (_name, id, why, extra) => {
    await start()
    put(id, 'm_x')
    const before = readFileSync(join(h.home, 'config.json'), 'utf8')
    const f = await patch(without([id]), extra)
    expect(await errFor(f.id)).toMatch(why)
    expect(readFileSync(join(h.home, 'config.json'), 'utf8')).toBe(before)
    expect(rows(id)).toBe(1)
  })

  test('the default thread (not Main) cannot be left out, even archived and with another default named in the same patch', async () => {
    h = await startHarness({
      config: ((c: { threads: unknown[] }) => ({
        ...c,
        default_thread: 'live',
        threads: [...c.threads, mk('old', 10, { archived: true }), mk('live', 12)],
      })) as never,
    })
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    expect(onDisk().default_thread).toBe('live')
    // a hand edit left the default archived; the patch moves the default to Main AND drops the old default in one go
    h.bridge.ctx.config.update((c) => ({
      ...c,
      threads: c.threads.map((t) => (t.id === 'live' ? { ...t, archived: true } : t)),
    }))
    expect(onDisk().threads.find((t: { id: string }) => t.id === 'live').archived).toBe(true)
    const before = readFileSync(join(h.home, 'config.json'), 'utf8')
    const f = await patch(without(['live']), { default_thread: 'general' })
    expect(await errFor(f.id)).toMatch(/default thread/)
    expect(readFileSync(join(h.home, 'config.json'), 'utf8')).toBe(before)
    expect(ids()).toContain('live')
  })

  test('an unknown id cannot be deleted: leaving out a thread that is not there changes no thread', async () => {
    await start()
    const before = ids()
    const f = await patch(onDisk().threads)
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    expect(ids()).toEqual(before)
  })

  test('an unsigned, a tampered and an unpinned-device delete change nothing', async () => {
    await start()
    put('old', 'm_old_1')
    const before = readFileSync(join(h.home, 'config.json'), 'utf8')
    const rev = onDisk().rev
    const signed = await h.app.sign({
      v: 1,
      type: 'config.patch',
      id: '01JBF3V7Q8K2M4N6P8R0S2T4AA',
      ts: new Date().toISOString(),
      base_rev: rev,
      patch: { threads: without(['keep_old']) },
    })
    const unsigned: Record<string, unknown> = { ...signed, id: '01JBF3V7Q8K2M4N6P8R0S2T4AB' }
    delete unsigned.osig
    h.relay.sendToBridge(unsigned, { durable: true })
    expect(await errFor(unsigned.id as string)).toBeTruthy()
    // the relay swaps which thread goes after the owner signed
    h.app.sendRaw(JSON.stringify({ ...signed, patch: { threads: without(['old']) } }))
    expect(await errFor(signed.id as string)).toBeTruthy()
    const rogue = new FakeApp({ relayWs: h.relay.wsBase })
    await rogue.connect()
    const forged = await rogue.sendConfigPatch(rev, { threads: without(['old']) })
    expect(await errFor(forged.id)).toBeTruthy()
    await rogue.close()
    expect(readFileSync(join(h.home, 'config.json'), 'utf8')).toBe(before)
    expect(rows('old')).toBe(1)
  })

  test('a 41st thread is refused while archived threads fill the cap, and deleting one archived thread makes room', async () => {
    h = await startHarness({
      config: ((c: { threads: Array<{ id: string }> }) => ({
        ...c,
        threads: [
          ...c.threads,
          ...Array.from({ length: 12 }, (_, i) => mk(`gone_${i}`, 100 + i, { archived: true })),
          ...Array.from({ length: MAX_THREADS - c.threads.length - 12 }, (_, i) => mk(`t_${i}`, 200 + i)),
        ],
      })) as never,
    })
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    expect(ids()).toHaveLength(MAX_THREADS)
    expect(MAX_THREADS_STORED).toBeGreaterThan(MAX_THREADS) // the schema reads more; the Mac does not write more yet (#1825)
    const more = () => [...onDisk().threads, mk('one_more', 500)]
    // the patch, the tool's own write path and the propose check all refuse the 41st
    const refused = await patch(more())
    expect(await errFor(refused.id)).toMatch(/at most 40 threads, including archived ones/)
    expect(() =>
      h.bridge.ctx.config.update((c) => ({ ...c, threads: [...c.threads, mk('via_update', 501) as never] })),
    ).toThrow(/including archived ones/)
    expect(ids()).toHaveLength(MAX_THREADS)
    // deleting one archived thread frees a place
    const del = await patch(without(['gone_0']))
    await h.relay.expectFrame('ack', (a) => a.ref === del.id, { direction: 'from_bridge' })
    expect(ids()).toHaveLength(MAX_THREADS - 1)
    const ok = await patch(more())
    await h.relay.expectFrame('ack', (a) => a.ref === ok.id, { direction: 'from_bridge' })
    expect(ids()).toContain('one_more')
    expect(ids()).toHaveLength(MAX_THREADS)
  })

  test('a thread with a card waiting for the owner is not deleted', async () => {
    await start()
    const made = await h.bridge.callTool('card', {
      thread_id: 'live',
      kind: 'generic',
      title: 'Review',
      primary_label: 'Approve',
      kill_label: 'Dismiss',
      risk: 'low',
      origin: 'chat',
    })
    expect(made.isError).toBeFalsy()
    h.bridge.ctx.config.update((c) => ({
      ...c,
      threads: c.threads.map((t) => (t.id === 'live' ? { ...t, archived: true } : t)),
    }))
    const before = readFileSync(join(h.home, 'config.json'), 'utf8')
    const f = await patch(without(['live']))
    expect(await errFor(f.id)).toMatch(/Answer or dismiss its waiting cards first/)
    expect(readFileSync(join(h.home, 'config.json'), 'utf8')).toBe(before)
    expect(h.bridge.ctx.ledger.list('pending').some((c) => c.thread_id === 'live')).toBe(true)
  })

  test('deleting a thread does not shorten the trust quiet window: its outside-text mark stays and quietSince still reads it', async () => {
    await start()
    const ctx = h.bridge.ctx
    const asked = ctx.clock.now() - 1000
    ctx.store.kvSet('outside_text_at:old', String(ctx.clock.now()))
    expect(quietSince(ctx, asked)).toBe(false)
    const f = await patch(without(['old']))
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    expect(ids()).not.toContain('old')
    expect(ctx.store.kvGet('outside_text_at:old')).toBeDefined()
    expect(quietSince(ctx, asked)).toBe(false)
  })

  test('a deleted id is never made again, and what was keyed by it is gone, so a new thread of the same name inherits nothing', async () => {
    await start()
    const db = h.bridge.ctx.store.db
    new WakeMeStore(db) // the tables are made by the stores that use them
    new WorkerStore(db)
    db.query(
      "INSERT INTO wake_me (id, lane, thread_id, at, note, set_at, state, changed_at) VALUES ('w1', 'old', 'old', 1, 'n', 1, 'armed', 1), ('w2', 'live', 'live', 1, 'n', 1, 'armed', 1)",
    ).run()
    db.query(
      "INSERT INTO worker_routes (message_id, thread_id, notification_json, woke_at, deadline_at) VALUES ('m1', 'old', '{}', 1, 2), ('m2', 'live', '{}', 1, 2)",
    ).run()
    h.bridge.ctx.store.kvSet('last_owner_at:old', '5')
    h.bridge.ctx.store.kvSet('last_owner_at:live', '5')
    const n = (sql: string, id: string) => (db.query(sql).get(id) as { n: number }).n
    const f = await patch(without(['old']))
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })

    expect(onDisk().deleted_threads).toEqual(['old'])
    expect(n('SELECT COUNT(*) AS n FROM wake_me WHERE thread_id = ?', 'old')).toBe(0)
    expect(n('SELECT COUNT(*) AS n FROM wake_me WHERE thread_id = ?', 'live')).toBe(1)
    expect(n('SELECT COUNT(*) AS n FROM worker_routes WHERE thread_id = ?', 'old')).toBe(0)
    expect(n('SELECT COUNT(*) AS n FROM worker_routes WHERE thread_id = ?', 'live')).toBe(1)
    expect(h.bridge.ctx.store.kvGet('last_owner_at:old')).toBeUndefined()
    expect(h.bridge.ctx.store.kvGet('last_owner_at:live')).toBe('5')
    // a thread made from the same name gets another id
    const slug = (x: string) => x.toLowerCase()
    expect(slugId(h.bridge.ctx, 'old', undefined, slug)).toBe('old_2')
    expect(() => slugId(h.bridge.ctx, 'x', 'old', slug)).toThrow(/already taken/)
    // and the config refuses the old id by name, from a patch or from the app's own slug
    const again = await patch([...onDisk().threads, mk('old', 20)])
    expect(await errFor(again.id)).toMatch(/belonged to a thread that was deleted/)
    // the list of deleted ids is the Mac's own: a patch cannot write it
    const forged = h.bridge.ctx.config.applyPatch(onDisk().rev, { deleted_threads: [] })
    expect(forged).toMatchObject({ ok: false, code: 'config_field_forbidden' })
    expect(onDisk().deleted_threads).toEqual(['old'])
  })

  test('the worker folder is the bridge’s own state, and the thread’s working folder and the files in it survive the delete', async () => {
    const work = join(testHome(), 'owners-repo')
    mkdirSync(join(work, 'src'), { recursive: true })
    writeFileSync(join(work, 'src', 'main.ts'), 'code')
    h = await startHarness({
      config: ((c: { threads: unknown[] }) => ({
        ...c,
        threads: [...c.threads, mk('old', 10, { archived: true, session_opts: { cwd: work } })],
      })) as never,
    })
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    const own = join(h.home, 'workers', 'old') // <talos home>/workers/<thread id>: the shape workerDir() builds
    mkdirSync(own, { recursive: true })
    writeFileSync(join(own, 'settings.json'), '{}')
    expect(own.startsWith(work)).toBe(false)
    const f = await patch(without(['old']))
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    expect(existsSync(own)).toBe(false)
    expect(readFileSync(join(work, 'src', 'main.ts'), 'utf8')).toBe('code')
  })

  test('a hand-edited config.json with more than 40 threads is not taken while the total cap holds: the last good config stays', async () => {
    await start()
    const good = onDisk()
    const edited = {
      ...good,
      rev: good.rev + 1,
      threads: [
        ...good.threads,
        ...Array.from({ length: MAX_THREADS }, (_, i) => mk(`hand_${i}`, 300 + i, { archived: true })),
      ],
    }
    expect(edited.threads.length).toBeGreaterThan(MAX_THREADS)
    writeFileSync(join(h.home, 'config.json'), JSON.stringify(edited))
    h.bridge.ctx.config.reloadIfChanged()
    expect(h.bridge.ctx.config.config.threads.map((t) => t.id)).not.toContain('hand_0')
    expect(h.bridge.ctx.config.config.threads).toHaveLength(good.threads.length)
    // a file at the limit is taken
    writeFileSync(
      join(h.home, 'config.json'),
      JSON.stringify({ ...edited, threads: edited.threads.slice(0, MAX_THREADS) }),
    )
    h.bridge.ctx.config.reloadIfChanged()
    expect(h.bridge.ctx.config.config.threads).toHaveLength(MAX_THREADS)
  })
})
