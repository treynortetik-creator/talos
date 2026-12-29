import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { copyToInbox, INBOX_MARKER, InboxError, inboxPath, inboxSeam, pruneInbox } from '../src/worker/inbox.ts'
import { CARD_RELAY, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const made: string[] = []
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), p))
  made.push(d)
  return d
}
const mode = (p: string) => statSync(p).mode & 0o777

describe('copyToInbox: the unit', () => {
  function setup() {
    const base = tmp('ib-')
    const media = join(base, 'home', 'media')
    mkdirSync(media, { recursive: true })
    writeFileSync(join(media, 'md_one.png'), 'picture bytes')
    return { media, root: join(base, '.talos-inbox'), base }
  }
  const copy = (s: { media: string; root: string }, source = join(s.media, 'md_one.png'), thread = 'trip') =>
    copyToInbox({ root: s.root, mediaDir: s.media, thread, source })
  afterEach(() => {
    inboxSeam.beforeRecheck = undefined
  })
  test('copies a media file into <root>/<thread>/ as 0600 in 0700 folders, the root too', () => {
    const s = setup()
    const out = copy(s)
    expect(out).toBe(join(inboxPath(s.root, 'trip'), 'md_one.png'))
    expect(readFileSync(out, 'utf8')).toBe('picture bytes')
    expect(mode(out)).toBe(0o600)
    expect(mode(inboxPath(s.root, 'trip'))).toBe(0o700)
    expect(mode(s.root)).toBe(0o700)
    expect(existsSync(join(s.media, 'md_one.png'))).toBe(true) // main's copy stays
    // no temp file left behind; the marker says Talos made this folder
    expect(readdirSync(inboxPath(s.root, 'trip')).sort()).toEqual([INBOX_MARKER, 'md_one.png'])
  })
  test('a link as the root or as the thread folder is refused and nothing is written through it', () => {
    for (const where of ['root', 'thread'] as const) {
      const s = setup()
      const target = tmp('ib-target-')
      if (where === 'root') symlinkSync(target, s.root)
      else {
        mkdirSync(s.root)
        symlinkSync(target, join(s.root, 'trip'))
      }
      expect(() => copy(s), where).toThrow(InboxError)
      expect(readdirSync(target), where).toEqual([])
    }
  })
  test('a thread id that is not a thread id is refused', () => {
    const s = setup()
    for (const thread of ['..', 'a/b', '', 'Trip', '.hidden'])
      expect(() => copy(s, undefined, thread), thread).toThrow(InboxError)
    expect(existsSync(s.root)).toBe(false)
  })
  test('a file that is not in the media folder, or reaches it through a link, is refused', () => {
    const s = setup()
    const outside = join(tmp('ib-out-'), 'secret.txt')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, join(s.media, 'md_link.png'))
    for (const source of [outside, join(s.media, 'md_link.png'), join(s.media, 'nope.png'), join(s.media, '..', 'x')])
      expect(() => copy(s, source), source).toThrow(InboxError)
    expect(existsSync(inboxPath(s.root, 'trip'))).toBe(false)
  })

  describe('a folder swapped for a link between the check and the act', () => {
    const swap = (dir: string, target: string) => {
      renameSync(dir, `${dir}.moved`)
      symlinkSync(target, dir)
    }
    for (const stage of ['write', 'rename'] as const)
      test(`before the ${stage}: refused, and nothing lands in the link's target`, () => {
        const s = setup()
        const target = tmp('ib-target-')
        let swapped = false
        inboxSeam.beforeRecheck = (st) => {
          if (st !== stage || swapped) return
          swapped = true
          swap(inboxPath(s.root, 'trip'), target)
        }
        expect(() => copy(s)).toThrow(InboxError)
        expect(swapped).toBe(true)
        expect(readdirSync(target)).toEqual([])
      })
    test('a prune whose folder is swapped for a link removes nothing in the target', () => {
      const s = setup()
      const dir = inboxPath(s.root, 'trip')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, INBOX_MARKER), '') // a folder Talos made: only those are pruned
      writeFileSync(join(dir, 'old.png'), 'x')
      utimesSync(join(dir, 'old.png'), new Date(0), new Date(0))
      const target = tmp('ib-target-')
      writeFileSync(join(target, 'old.png'), 'precious')
      utimesSync(join(target, 'old.png'), new Date(0), new Date(0))
      let swapped = false
      inboxSeam.beforeRecheck = (st) => {
        if (st !== 'unlink' || swapped) return
        swapped = true
        swap(dir, target)
      }
      pruneInbox(s.root, 'trip', Date.now(), { maxAgeMs: 1000, maxBytes: 1e9 })
      expect(swapped).toBe(true)
      expect(readFileSync(join(target, 'old.png'), 'utf8')).toBe('precious')
    })
  })
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})
/** The test root of the inbox. Never the real ~/.talos-inbox: the harness and the worker both get this one. */
let inboxRoot = ''
async function hub(extraThreads: unknown[] = []) {
  inboxRoot = join(tmp('ib-root-'), '.talos-inbox')
  h = await startHarness({
    relay: CARD_RELAY,
    env: { TALOS_INBOX_ROOT: inboxRoot },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', 'Trip', { session: 'dedicated' }),
        thread('shared_one', 'Shared'),
        ...extraThreads,
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}
describe('archiving preserves the inbox', () => {
  function seed(thread: string) {
    const dir = join(inboxRoot, thread)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, INBOX_MARKER), '') // as a folder Talos made carries it
    writeFileSync(join(dir, 'f.png'), 'x')
    return dir
  }
  const archivedOnDisk = (hh: { home: string }, id: string) =>
    (
      JSON.parse(readFileSync(join(hh.home, 'config.json'), 'utf8')).threads as Array<{ id: string; archived: boolean }>
    ).some((t) => t.id === id && t.archived)
  test('an owner config.patch that archives a thread keeps it', async () => {
    const hh = await hub([thread('scratch', 'Scratch', { kind: 'agent' })])
    const archived = seed('scratch')
    const kept = seed('trip')
    const cfg = JSON.parse(readFileSync(join(hh.home, 'config.json'), 'utf8'))
    const patch = await hh.app.sendConfigPatch(cfg.rev, {
      threads: cfg.threads.map((t: { id: string }) => (t.id === 'scratch' ? { ...t, archived: true } : t)),
    })
    await hh.relay.expectFrame('ack', (a) => a.ref === patch.id, { direction: 'from_bridge' })
    await waitFor(() => archivedOnDisk(hh, 'scratch'))
    expect(readFileSync(join(archived, 'f.png'), 'utf8')).toBe('x')
    expect(existsSync(kept)).toBe(true)
  })
})

test('placing a file preserves an existing file in an unmarked shared folder', () => {
  const base = tmp('inbox-collision-')
  const mediaDir = join(base, 'media')
  const root = join(base, 'shared')
  const folder = join(root, 'trip')
  mkdirSync(folder, { recursive: true })
  mkdirSync(mediaDir)
  const name = 'md_01K0000000000000000000000A.txt'
  const original = join(folder, name)
  writeFileSync(original, 'existing notes')
  const source = join(mediaDir, name)
  writeFileSync(source, 'attachment')
  expect(existsSync(join(folder, INBOX_MARKER))).toBe(false)
  try {
    copyToInbox({ root, mediaDir, thread: 'trip', source })
  } catch (e) {
    if (!(e instanceof InboxError)) throw e
  }
  expect(readFileSync(original, 'utf8')).toBe('existing notes')
})

test('placing a file never replaces a link or a folder already in an unmarked shared folder', () => {
  const base = tmp('inbox-collision-link-')
  const mediaDir = join(base, 'media')
  const root = join(base, 'shared')
  const folder = join(root, 'trip')
  mkdirSync(folder, { recursive: true })
  mkdirSync(mediaDir)
  const target = join(base, 'elsewhere.txt')
  writeFileSync(target, 'someone else')
  const linked = 'md_01K0000000000000000000000B.txt'
  symlinkSync(target, join(folder, linked))
  writeFileSync(join(mediaDir, linked), 'attachment')
  expect(() => copyToInbox({ root, mediaDir, thread: 'trip', source: join(mediaDir, linked) })).toThrow(InboxError)
  expect(lstatSync(join(folder, linked)).isSymbolicLink()).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe('someone else')
  const dirName = 'md_01K0000000000000000000000C.txt'
  mkdirSync(join(folder, dirName))
  writeFileSync(join(mediaDir, dirName), 'attachment')
  expect(() => copyToInbox({ root, mediaDir, thread: 'trip', source: join(mediaDir, dirName) })).toThrow(InboxError)
  expect(lstatSync(join(folder, dirName)).isDirectory()).toBe(true)
  expect(readdirSync(folder).filter((f) => f.endsWith('.tmp'))).toEqual([])
})
