// More ignored files than a point's record keeps is a warning, not a refusal: the undo still offers the new files it
// can prove are new (by birth time), and the plan says its record of ignored files was incomplete.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { type RunAsync, runCommandAsync } from '../src/run-command.ts'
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

const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-cap-')))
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

describe('restore: more ignored files than the record keeps', () => {
  test(
    'the plan warns and still offers a new file',
    async () => {
      const r = join(root, 'repo')
      mkdirSync(r)
      git(r, 'init', '-q', '-b', 'main')
      writeFileSync(join(r, '.gitignore'), 'cache/\n')
      writeFileSync(join(r, 'a.txt'), 'a\n')
      git(r, 'add', '-A')
      git(r, 'commit', '-q', '-m', 'one')
      mkdirSync(join(r, 'cache'))
      for (let i = 0; i <= IGNORED_MAX_PATHS; i++) writeFileSync(join(r, 'cache', `f${i}`), '')
      const points = new UndoPoints(new Database(':memory:'))
      const undoDir = join(root, 'store')
      const s = await snapshotFolder({ folder: r, thread: 'main', turn: 'm_1', undoDir, env: gitEnv })
      if (s.state !== 'ready' || s.kind !== 'git') throw new Error('no git point')
      expect(s.ignoredIncomplete).toBeUndefined() // the big folder is left out; the rest keeps its stats
      expect(s.ignoredSkipped).toEqual(['cache/'])
      points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: 1 }) // at 1: a file made after is born after the point, with no wait for the file system's clock
      const row = points.get('m_1')
      if (row?.state !== 'ready') throw new Error('no point')
      writeFileSync(join(r, 'made.txt'), 'new\n')
      const trusted = { probe: async () => true, fsTypeOf: async () => 'apfs', trustCache: new Map() as TrustCache }
      const plan = await planRestore(row, { ...trusted, undoDir, env: gitEnv })
      if (!plan.ok) throw new Error(plan.why)
      expect(plan.noDeletes).toBeUndefined()
      expect(plan.extra).toEqual(['made.txt'])
      expect(plan.warning).toEqual({ why: 'incomplete' })
    },
    t(120_000),
  )
})

describe('snapshot at the ignored-file cap: the number of git calls does not grow with the ignored folders', () => {
  test(
    'a cap hit with 60 ignored folders costs a fixed few listings, and keeps the small folders',
    async () => {
      const r = join(root, 'many')
      mkdirSync(r)
      git(r, 'init', '-q', '-b', 'main')
      writeFileSync(join(r, '.gitignore'), 'cache/\ntmp*/\n')
      writeFileSync(join(r, 'a.txt'), 'a\n')
      git(r, 'add', '-A')
      git(r, 'commit', '-q', '-m', 'one')
      mkdirSync(join(r, 'cache'))
      for (let i = 0; i <= IGNORED_MAX_PATHS; i++) writeFileSync(join(r, 'cache', `f${i}`), '')
      for (let d = 0; d < 60; d++) {
        mkdirSync(join(r, `tmp${d}`))
        writeFileSync(join(r, `tmp${d}`, 'x'), '')
      }
      let listings = 0
      const run: RunAsync = (cmd, cwd, opts) => {
        if (cmd.includes('ls-files') && (cmd.includes('-i') || cmd.includes('--ignored'))) listings++
        return runCommandAsync(cmd, cwd, opts)
      }
      const s = await snapshotFolder({
        folder: r,
        thread: 'main',
        turn: 'm_1',
        undoDir: join(root, 'store-many'),
        env: gitEnv,
        run,
        ignoredCache: new Map(),
      })
      if (s.state !== 'ready' || s.kind !== 'git') throw new Error('no git point')
      expect(s.ignoredSkipped).toEqual(['cache/'])
      expect(s.ignored?.length).toBe(60)
      expect(listings).toBeLessThanOrEqual(4)
    },
    t(120_000),
  )
})
