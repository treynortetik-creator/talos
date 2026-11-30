// With the ignored-file cap hit, a file that holds content from before the turn is never offered for deletion: the
// record keeps stats for every ignored file outside the folders it dropped, so the gone/changed check still runs.
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { UndoPoints } from '../src/undo/points.ts'
import { planRestore, type TrustCache } from '../src/undo/restore.ts'
import { IGNORED_MAX_PATHS, snapshotFolder } from '../src/undo/snapshot.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-capsecret-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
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
/** A repo whose cache/ holds more ignored files than a point keeps, and an ignored .env with the only copy of a secret. */
async function atCap() {
  const r = join(root, `repo${n++}`)
  mkdirSync(r)
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, '.gitignore'), '.env\ncache/\n')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  writeFileSync(join(r, '.env'), 'SECRET=only-copy\n')
  mkdirSync(join(r, 'cache'))
  for (let i = 0; i <= IGNORED_MAX_PATHS; i++) writeFileSync(join(r, 'cache', `f${i}`), '')
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = join(root, `store${n}`)
  const s = await snapshotFolder({ folder: r, thread: 'main', turn: 'm_1', undoDir, env: gitEnv })
  points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: Date.now() })
  const row = points.get('m_1')
  if (row?.state !== 'ready') throw new Error('no point')
  await Bun.sleep(30)
  const trusted = { probe: async () => true, fsTypeOf: async () => 'ext4', trustCache: new Map() as TrustCache }
  return { r, row, plan: () => planRestore(row, { ...trusted, undoDir, env: gitEnv }) }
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
})
