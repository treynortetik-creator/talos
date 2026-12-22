// With the ignored-file cap hit, a file that holds content from before the turn is never offered for deletion: the
// record keeps stats for every ignored file outside the folders it dropped, so the gone/changed check still runs.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { DIGEST_KEY_FILE, DIGEST_MAX_FILE, DIGEST_MAX_TOTAL } from '../src/undo/ignored-digest.ts'
import { UndoPoints } from '../src/undo/points.ts'
import { planRestore, type TrustCache, UNDO_DELETES } from '../src/undo/restore.ts'
import { IGNORED_MAX_PATHS, snapshotFolder } from '../src/undo/snapshot.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-capsecret-')))
afterAll(() => rmSync(root, { recursive: true, force: true }), t(60_000)) // about 40,000 small files by the end
const gitEnv = {
  ...process.env,
  HOME: root,
  GIT_AUTHOR_NAME: 'Alex Example',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Example',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
}
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
}
let n = 0
/** A repo whose .gitignore holds `ignore`, with one tracked file. */
function repoWith(ignore: string) {
  const r = join(root, `repo${n++}`)
  mkdirSync(r)
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, '.gitignore'), ignore)
  writeFileSync(join(r, 'a.txt'), 'a\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  return r
}
/** A point of `r` taken now. At 1: a file made after is born after it, with no wait for the file system's clock. */
async function pointOf(r: string, store = join(root, `store${n++}`)) {
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = store
  const warned: string[] = []
  const warn = (msg: string, fields?: Record<string, unknown>) => warned.push(`${msg} ${JSON.stringify(fields ?? {})}`)
  const s = await snapshotFolder({ folder: r, thread: 'main', turn: 'm_1', undoDir, env: gitEnv, warn })
  if (s.state !== 'ready' || s.kind !== 'git') throw new Error('no git point')
  points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: 1 })
  const row = points.get('m_1')
  if (row?.state !== 'ready') throw new Error('no point')
  const trusted = { probe: async () => true, fsTypeOf: async () => 'ext4', trustCache: new Map() as TrustCache }
  return { s, row, undoDir, warned, plan: (using = row) => planRestore(using, { ...trusted, undoDir, env: gitEnv }) }
}
/** A repo whose cache/ holds more ignored files than a point keeps, and an ignored .env with the only copy of a secret. */
async function atCap() {
  const r = repoWith('.env\ncache/\n')
  writeFileSync(join(r, '.env'), 'SECRET=only-copy\n')
  mkdirSync(join(r, 'cache'))
  for (let i = 0; i <= IGNORED_MAX_PATHS; i++) writeFileSync(join(r, 'cache', `f${i}`), '')
  return { r, ...(await pointOf(r)) }
}

describe('restore at the ignored-file cap: pre-turn content is never offered for deletion', () => {
  test(
    'cp .env notes.txt; rm .env: notes.txt, the only copy of the secret, is not offered',
    async () => {
      const { r, plan } = await atCap()
      copyFileSync(join(r, '.env'), join(r, 'notes.txt'))
      rmSync(join(r, '.env'))
      const p = await plan()
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual([])
      expect(p.leftInPlace).toContain('notes.txt')
    },
    t(120_000),
  )

  test(
    '.env un-ignored and rewritten through a temp file and rename: .env is not offered',
    async () => {
      const { r, plan } = await atCap()
      writeFileSync(join(r, '.gitignore'), 'cache/\n')
      writeFileSync(join(r, '.env.tmp'), 'SECRET=edited\n')
      renameSync(join(r, '.env.tmp'), join(r, '.env'))
      const p = await plan()
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).not.toContain('.env')
      expect(p.leftInPlace).toContain('.env')
    },
    t(120_000),
  )

  test(
    'a file in the dropped folder that the turn un-ignored is never offered either',
    async () => {
      const { r, plan } = await atCap()
      writeFileSync(join(r, '.gitignore'), '.env\n') // cache/ is no longer ignored: its files are untracked now
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan()
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual(['made.txt'])
      expect(p.extra.some((f) => f.startsWith('cache/'))).toBe(false)
    },
    t(120_000),
  )
  test(
    'cp .env notes.txt, then .env rewritten to the same size with its old mtime put back: notes.txt is not offered',
    async () => {
      const { r, plan } = await atCap()
      const was = lstatSync(join(r, '.env'))
      copyFileSync(join(r, '.env'), join(r, 'notes.txt'))
      writeFileSync(join(r, '.env'), 'SECRET=0nly-copy\n') // the same length as the old content
      utimesSync(join(r, '.env'), was.atimeMs / 1000, was.mtimeMs / 1000) // what a rewrite inside one clock tick looks like
      const p = await plan()
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual([])
      expect(p.leftInPlace).toContain('notes.txt')
      expect(p.noDeletes).toEqual({ why: 'ignored_gone', example: '.env' })
    },
    t(120_000),
  )

  test(
    '.env replaced by a new file with the same content (a new inode): the content is still there, so new files are offered',
    async () => {
      const { r, plan } = await atCap()
      writeFileSync(join(r, '.env.new'), 'SECRET=only-copy\n')
      renameSync(join(r, '.env.new'), join(r, '.env'))
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan()
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual(['made.txt'])
    },
    t(120_000),
  )

  test(
    'a point from the older version (a [mtime, size] pair, no digest): nothing is offered, and it says there is no full record',
    async () => {
      const { r, row, plan } = await atCap()
      const rec = JSON.parse(row.ignored_json ?? '{}') as { stats: Record<string, unknown[]> }
      const old = Object.fromEntries(
        Object.keys(rec.stats).map((f) => [f, [lstatSync(join(r, f)).mtimeMs, lstatSync(join(r, f)).size]]),
      )
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan({ ...row, ignored_json: JSON.stringify({ ...rec, stats: old }) })
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual([])
      expect(p.leftInPlace).toContain('made.txt')
      expect(p.noDeletes).toEqual({ why: 'no_record' })
    },
    t(120_000),
  )

  test(
    'the digest key is gone at restore: nothing is offered (a file that cannot be checked is never taken as unchanged)',
    async () => {
      const { r, plan, undoDir } = await atCap()
      rmSync(join(undoDir, DIGEST_KEY_FILE))
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan()
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual([])
      expect(p.noDeletes).toEqual({ why: 'no_record' })
    },
    t(120_000),
  )
})

describe('the ignored record holds no guessable form of an ignored file', () => {
  test(
    'no plain hash of the content, a key kept apart in a 0600 file, and a different key gives a different digest',
    async () => {
      const a = await atCap()
      const b = await atCap()
      const body = readFileSync(join(a.r, '.env'))
      for (const h of ['sha256', 'sha1', 'md5'] as const)
        for (const enc of ['hex', 'base64', 'base64url'] as const)
          expect(a.row.ignored_json).not.toContain(createHash(h).update(body).digest(enc).slice(0, 16)) // not even a prefix
      expect(a.row.ignored_json).not.toContain('only-copy')
      const key = join(a.undoDir, DIGEST_KEY_FILE)
      expect(lstatSync(key).mode & 0o777).toBe(0o600)
      expect(lstatSync(a.undoDir).mode & 0o777).toBe(0o700)
      expect(readFileSync(key).equals(readFileSync(join(b.undoDir, DIGEST_KEY_FILE)))).toBe(false)
      const digest = (j: string | null) => (JSON.parse(j ?? '{}').stats['.env'] as unknown[])[1]
      expect(typeof digest(a.row.ignored_json)).toBe('string')
      expect(digest(a.row.ignored_json)).not.toBe(digest(b.row.ignored_json)) // the same content, a different key
    },
    t(120_000),
  )

  test(
    'an empty file has a digest, and a file over the cap keeps its size, inode and ctime instead',
    async () => {
      const r = repoWith('big.bin\nempty\n')
      writeFileSync(join(r, 'big.bin'), Buffer.alloc(DIGEST_MAX_FILE + 1, 7))
      writeFileSync(join(r, 'empty'), '')
      const { s } = await pointOf(r)
      expect(s.ignoredStats?.empty?.length).toBe(2)
      expect(s.ignoredStats?.['big.bin']?.length).toBe(3)
      expect(s.ignoredStats?.['big.bin']?.[0]).toBe(DIGEST_MAX_FILE + 1)
    },
    t(120_000),
  )

  test(
    'a file over the digest cap that is untouched: new files are still offered',
    async () => {
      const r = repoWith('big.bin\n')
      writeFileSync(join(r, 'big.bin'), Buffer.alloc(DIGEST_MAX_FILE + 1, 7))
      const { row, plan } = await pointOf(r)
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan(row)
      if (!p.ok) throw new Error(p.why)
      expect(p.noDeletes).toBeUndefined()
      expect(p.extra).toEqual(['made.txt'])
    },
    t(120_000),
  )

  test(
    'a file over the digest cap rewritten to the same size with its old mtime put back reads as changed',
    async () => {
      const r = repoWith('big.bin\n')
      writeFileSync(join(r, 'big.bin'), Buffer.alloc(DIGEST_MAX_FILE + 1, 7))
      const { row, plan } = await pointOf(r)
      const was = lstatSync(join(r, 'big.bin'))
      copyFileSync(join(r, 'big.bin'), join(r, 'notes.bin'))
      writeFileSync(join(r, 'big.bin'), Buffer.alloc(DIGEST_MAX_FILE + 1, 8)) // the same length, other content
      utimesSync(join(r, 'big.bin'), was.atimeMs / 1000, was.mtimeMs / 1000)
      const p = await plan(row)
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual([])
      expect(p.noDeletes).toEqual({ why: 'ignored_gone', example: 'big.bin' })
    },
    t(120_000),
  )

  test(
    'an ignored link to a FIFO is never followed, and a retargeted link reads as changed',
    async () => {
      const r = repoWith('pipe\nlink\n')
      if (spawnSync('mkfifo', [join(r, 'pipe')]).status !== 0) throw new Error('mkfifo')
      symlinkSync('pipe', join(r, 'link')) // opening it would block for ever: a read must not follow it
      const { s, row, plan, undoDir } = await pointOf(r)
      expect(Object.keys(s.ignoredStats ?? {})).toEqual(['link']) // git lists links and files, not a FIFO
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const same = await plan(row)
      if (!same.ok) throw new Error(same.why)
      expect(same.extra).toEqual(['made.txt'])
      rmSync(join(r, 'link'))
      symlinkSync('pipx', join(r, 'link')) // a target of the same length: only its text differs
      const moved = await plan(row)
      if (!moved.ok) throw new Error(moved.why)
      expect(moved.extra).toEqual([])
      expect(moved.noDeletes).toEqual({ why: 'ignored_gone', example: 'link' })
      expect(existsSync(join(undoDir, DIGEST_KEY_FILE))).toBe(true)
    },
    t(120_000),
  )
  test(
    'at most DIGEST_MAX_TOTAL bytes are read for one record: the file past it is kept by inode and ctime, and the rest still counts',
    async () => {
      const r = repoWith('blob*\n')
      const files = DIGEST_MAX_TOTAL / DIGEST_MAX_FILE + 1
      for (let i = 0; i < files; i++) writeFileSync(join(r, `blob${i}`), Buffer.alloc(DIGEST_MAX_FILE, i))
      const { s, row, plan } = await pointOf(r)
      const stats = Object.values(s.ignoredStats ?? {})
      expect(stats.length).toBe(files)
      expect(stats.filter((st) => st.length === 2).length).toBe(files - 1)
      expect(stats.filter((st) => st.length === 3).length).toBe(1) // the one that would not fit keeps its inode and ctime
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan(row)
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual(['made.txt']) // and the rest of the record is still good
    },
    t(120_000),
  )
  test(
    'a zero-byte key file (the disk filled after the create) is replaced, says so, and digests work again',
    async () => {
      const store = join(root, `store${n++}`)
      mkdirSync(store)
      writeFileSync(join(store, DIGEST_KEY_FILE), '')
      const r = repoWith('.env\n')
      writeFileSync(join(r, '.env'), 'SECRET=x\n')
      const { row, plan, warned } = await pointOf(r, store)
      expect(lstatSync(join(store, DIGEST_KEY_FILE)).size).toBe(32)
      expect(lstatSync(join(store, DIGEST_KEY_FILE)).mode & 0o777).toBe(0o600)
      expect(warned.join('\n')).toContain('damaged')
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan(row)
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual(['made.txt'])
    },
    t(120_000),
  )

  test(
    'a key file that is a link is replaced by a real file and what the link pointed at is left alone',
    async () => {
      const store = join(root, `store${n++}`)
      mkdirSync(store)
      const other = join(root, `other${n}`)
      writeFileSync(other, 'precious')
      symlinkSync(other, join(store, DIGEST_KEY_FILE))
      const r = repoWith('.env\n')
      writeFileSync(join(r, '.env'), 'SECRET=x\n')
      await pointOf(r, store)
      expect(lstatSync(join(store, DIGEST_KEY_FILE)).isFile()).toBe(true)
      expect(readFileSync(other, 'utf8')).toBe('precious')
    },
    t(120_000),
  )

  test(
    'a key that cannot be made is said plainly, the point is still taken, and a restore offers nothing',
    async () => {
      const store = join(root, `store${n++}`)
      mkdirSync(join(store, DIGEST_KEY_FILE), { recursive: true }) // a folder in the way: nothing can replace it
      const r = repoWith('.env\n')
      writeFileSync(join(r, '.env'), 'SECRET=x\n')
      const { s, row, plan, warned } = await pointOf(r, store)
      expect(warned.join('\n')).toContain('could not be made')
      expect(s.ignoredStats?.['.env']).toEqual([9])
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan(row)
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual([])
      expect(p.noDeletes).toEqual({ why: 'no_record' })
    },
    t(120_000),
  )

  test(
    'a key made again after the point (a lost one): the card reads no full record, not "gone or changed"',
    async () => {
      const r = repoWith('.env\n')
      writeFileSync(join(r, '.env'), 'SECRET=x\n')
      const { row, plan, undoDir } = await pointOf(r)
      writeFileSync(join(undoDir, DIGEST_KEY_FILE), Buffer.alloc(32, 9)) // another valid key
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const p = await plan(row)
      if (!p.ok) throw new Error(p.why)
      expect(p.extra).toEqual([])
      expect(p.noDeletes).toEqual({ why: 'no_record' })
    },
    t(120_000),
  )

  test(
    'two points taken at once with no key yet end with one key that both can be checked against, and no temp file',
    async () => {
      const store = join(root, `store${n++}`)
      const r1 = repoWith('.env\n')
      const r2 = repoWith('.env\n')
      writeFileSync(join(r1, '.env'), 'SECRET=one\n')
      writeFileSync(join(r2, '.env'), 'SECRET=two\n')
      const [a, b] = await Promise.all([pointOf(r1, store), pointOf(r2, store)])
      expect(readdirSync(store)).toEqual([DIGEST_KEY_FILE])
      for (const [r, x] of [
        [r1, a],
        [r2, b],
      ] as const) {
        writeFileSync(join(r, 'made.txt'), 'new\n')
        const p = await x.plan(x.row)
        if (!p.ok) throw new Error(p.why)
        expect(p.extra).toEqual(['made.txt'])
      }
    },
    t(120_000),
  )
})
