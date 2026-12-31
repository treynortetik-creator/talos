// A side chat marked `drops` goes after a day without a message; nothing else ever does (side-chat-drop.ts).
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { HISTORY_RESET_KEY } from '../src/history-recover.ts'
import { threadLane } from '../src/session-lane.ts'
import { dueSideChats, SideChatDrops, waitsFor } from '../src/side-chat-drop.ts'
import { StepJobStore } from '../src/step-jobs/store.ts'
import { describeThreadChanges } from '../src/thread-changes.ts'
import { WakeMeStore } from '../src/wake-me/store.ts'
import { type Harness, startHarness } from './helpers.ts'

const H = 3600_000
const now = Date.parse('2031-01-10T12:00:00.000Z')
const ago = (h: number) => new Date(now - h * H).toISOString()
const mk = (id: string, x = {}) => ({
  ...{ id, name: id, order: 9, kind: 'fixed', notify: 'all', archived: false, created_at: ago(30) },
  ...x,
})
const side = mk('s', { parent_id: 'p', drops: true })
const due = (t: object = {}, last?: number, held = false) =>
  dueSideChats({ threads: [{ ...side, ...t }] as never, defaultThread: 'p', now, newest: () => last, held: () => held })

test.each([
  ['fresh stays', { created_at: ago(1) }, undefined, false, []],
  ['23 hours stays', {}, now - 23 * H, false, []],
  ['25 hours goes', {}, now - 25 * H, false, ['s']],
  ['no message: its making counts', { created_at: ago(25) }, undefined, false, ['s']],
  ['working or a waiting card stays', {}, now - 25 * H, true, []],
  ['unclear time stays', { created_at: 'x' }, undefined, false, []],
  ['a time ahead stays', {}, now + H, false, []],
  ['made less than a day ago stays', { created_at: ago(10) }, now - 25 * H, false, []],
  ['unmarked never goes', { drops: undefined }, now - 99 * H, false, []],
  ['not a side chat never goes', { parent_id: undefined }, now - 99 * H, false, []],
  ['archived never goes', { archived: true }, now - 99 * H, false, []],
])('%s', (_n, t, last, held, want) => expect(due(t, last, held)).toEqual(want))

let h: Harness
afterEach(async () => h?.stop())
const seed = (...t: object[]) =>
  startHarness({ config: ((c: { threads: unknown[] }) => ({ ...c, threads: [...c.threads, mk('p'), ...t] })) as never })
const marked = () => mk('mark', { parent_id: 'p', drops: true })
const quiet = () => {}
/** Looks every 30 s from `from` to `to` seconds after `now`; everything the looks removed. */
const lookEvery = (d: SideChatDrops, from: number, to: number) => {
  const out: string[] = []
  for (let s = from; s <= to; s += 30) out.push(...d.look(true, now + s * 1000))
  return out
}

test('dropThreads removes only marked side chats and records the id as deleted', async () => {
  h = await seed(marked(), mk('kept', { parent_id: 'p' }))
  // Main's conversation hears nothing of a side chat, until it's kept
  expect(describeThreadChanges([], h.bridge.ctx.config.config.threads)).not.toContain('mark')
  expect(h.bridge.ctx.config.dropThreads(['mark', 'kept', 'p'])).toEqual(['mark'])
  const disk = JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8'))
  expect(disk.threads.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining(['p', 'kept']))
  expect(disk.threads.some((t: { id: string }) => t.id === 'mark')).toBe(false)
  expect(disk.deleted_threads).toEqual(['mark'])
})

test('a gap between looks (the Mac slept) starts the settle time again', async () => {
  h = await seed(marked())
  const d = new SideChatDrops(h.bridge.ctx, quiet, () => false)
  expect(lookEvery(d, 0, 60)).toEqual([])
  expect(lookEvery(d, 600, 600)).toEqual([]) // woke after ten minutes: the link may be dead
  expect(lookEvery(d, 630, 780)).toEqual(['mark'])
})

test('a step of a plan that is not finished counts like a message', async () => {
  h = await seed(marked())
  const job = { id: 'j1', thread_id: 'mark', name: 'Trip', steps: [{ text: 'Book', state: 'open' }] } as never
  new StepJobStore(h.bridge.ctx.store.db, h.bridge.ctx.log).add(job, now - H)
  expect(lookEvery(new SideChatDrops(h.bridge.ctx, quiet, () => false), 0, 300)).toEqual([])
})

test('a history begun anew counts as activity', async () => {
  h = await seed(marked())
  h.bridge.ctx.store.kvSet(HISTORY_RESET_KEY, new Date(now - H).toISOString())
  expect(lookEvery(new SideChatDrops(h.bridge.ctx, quiet, () => false), 0, 300)).toEqual([])
})

test('a reminder waiting for the thread keeps it', async () => {
  h = await seed(marked())
  expect(waitsFor(h.bridge.ctx, 'mark')).toBe(false)
  const row = { id: 'w1', lane: threadLane('mark'), thread_id: 'mark', at: now + 99 * H, note: 'Friday', set_at: now }
  new WakeMeStore(h.bridge.ctx.store.db).reserve(row, 9)
  expect(waitsFor(h.bridge.ctx, 'mark')).toBe(true)
})

test('restoring or moving a marked side chat clears the mark', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'side-chat-'))
  const path = join(dir, 'config.json')
  const cfg = loadExampleConfig('default')
  const more = [
    mk('p'),
    mk('arch', { parent_id: 'p', drops: true, archived: true }),
    mk('mv', { parent_id: 'p', drops: true }),
  ]
  writeFileSync(path, JSON.stringify({ ...cfg, threads: [...cfg.threads, ...more] }))
  const c = new ConfigFile(path, { roots: { home: dir, talosHome: dir }, subthreadsSupported: () => true })
  c.load()
  const edit = (id: string, x: object) =>
    c.applyPatch(c.config.rev, { threads: c.config.threads.map((t) => (t.id === id ? { ...t, ...x } : t)) })
  expect(edit('arch', { archived: false }).ok && edit('mv', { parent_id: null }).ok).toBe(true)
  expect(c.config.threads.filter((t) => t.drops)).toEqual([])
  rmSync(dir, { recursive: true })
})
