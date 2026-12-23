// With the ignored-file cap hit, a file that holds content from before the turn is never offered for deletion: the
// record keeps stats for every ignored file outside the folders it dropped, so the gone/changed check still runs.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { DIGEST_KEY_FILE } from '../src/undo/ignored-digest.ts'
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
})
