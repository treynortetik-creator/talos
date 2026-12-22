// A copy restore puts each file back by writing a temp file next to it and renaming it over the target, so a copy that
// fails leaves the file the owner has now exactly as it is, and the result says that file was not put back.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UndoPoints } from '../src/undo/points.ts'
import { applyRestore, planRestore, type TrustCache, UNDO_DELETES } from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-copyback-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const d = join(root, `${name}-${n++}`)
  mkdirSync(d, { recursive: true })
  return realpathSync(d)
}
const home = fresh('home')
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home }
const trusted = () => ({
  probe: async () => true,
  fsTypeOf: async () => 'apfs',
  trustCache: new Map() as TrustCache,
})

async function point(folder: string) {
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = fresh('store')
  const s = await snapshotFolder({ folder, thread: 'main', turn: 'm_1', undoDir, env })
  points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: 1 })
  const row = points.get('m_1')
  if (row?.state !== 'ready') throw new Error(`no ready point: ${JSON.stringify(s)}`)
  return { row, undoDir }
}

// skip: root reads any file, so an unreadable saved copy cannot be made there
describe.skipIf(process.getuid?.() === 0)('restore: a copy that cannot put one file back', () => {
  test('the file stays as it is, is named as not put back, and the others still come back', async () => {
    const d = fresh('plain')
    writeFileSync(join(d, 'a.txt'), 'a\n')
    writeFileSync(join(d, 'b.txt'), 'b\n')
    const { row, undoDir } = await point(d)
    expect(row.kind).toBe('copy')
    writeFileSync(join(d, 'a.txt'), 'edited a\n')
    writeFileSync(join(d, 'b.txt'), 'edited b\n')
    // the saved copy of a.txt cannot be read: copying it fails
    const saved = join(row.path as string, 'a.txt')
    chmodSync(saved, 0o000)
    try {
      const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: [] })
      if (!done.ok) throw new Error(done.why)
      expect(done.failed).toEqual(['a.txt'])
      expect(done.rewritten).toEqual(['b.txt'])
      expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('edited a\n') // not lost, not half written
      expect(readFileSync(join(d, 'b.txt'), 'utf8')).toBe('b\n')
      expect(readdirSync(d).sort()).toEqual(['a.txt', 'b.txt']) // no temp file left behind
    } finally {
      chmodSync(saved, 0o644)
    }
  })

  test('a file deleted since stays missing when its saved copy cannot be read, and no temp file is left', async () => {
    const d = fresh('plain')
    writeFileSync(join(d, 'a.txt'), 'a\n')
    const { row, undoDir } = await point(d)
    rmSync(join(d, 'a.txt'))
    const saved = join(row.path as string, 'a.txt')
    chmodSync(saved, 0o000)
    try {
      const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: [] })
      if (!done.ok) throw new Error(done.why)
      expect(done.failed).toEqual(['a.txt'])
      expect(existsSync(join(d, 'a.txt'))).toBe(false)
      expect(readdirSync(d)).toEqual([])
    } finally {
      chmodSync(saved, 0o644)
    }
  })
})

const STALE = '.talos-restore-0123456789ab'
const OWNER_FILE = '.talos-restore-notes.md'
const OWNER_BACKUP = `${STALE}.bak`
const gitEnv = {
  ...env,
  GIT_AUTHOR_NAME: 'Alex Example',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Example',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
}
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

describe('restore: a temp file a crash left behind', () => {
  test('in a copy folder it is never listed as new', async () => {
    const d = fresh('plain')
    writeFileSync(join(d, 'a.txt'), 'a\n')
    const { row, undoDir } = await point(d)
    writeFileSync(join(d, 'made.txt'), 'new\n')
    writeFileSync(join(d, STALE), 'half a file')
    writeFileSync(join(d, OWNER_BACKUP), 'a real backup')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra.sort()).toEqual([OWNER_BACKUP, 'made.txt'])
    expect(plan.leftInPlace).toEqual([])
  })

  test('a temp file a crash left, at any depth, is not saved into a copy point', async () => {
    const d = fresh('plain')
    mkdirSync(join(d, 'sub', 'deeper'), { recursive: true })
    writeFileSync(join(d, 'a.txt'), 'a\n')
    writeFileSync(join(d, 'sub', 'deeper', STALE), 'half a file')
    const ownerPath = join(d, 'sub', 'deeper', OWNER_FILE)
    writeFileSync(ownerPath, 'owner notes')
    const { row, undoDir } = await point(d)
    expect(row.kind).toBe('copy')
    expect(existsSync(join(row.path as string, 'sub', 'deeper', STALE))).toBe(false)
    expect(existsSync(join(row.path as string, 'a.txt'))).toBe(true)
    expect(existsSync(join(d, 'sub', 'deeper', STALE))).toBe(true) // the stale file itself is left alone
    rmSync(ownerPath)
    const restored = await applyRestore(row, { ...trusted(), undoDir, env, deletes: [] })
    expect(restored.ok).toBe(true)
    expect(readFileSync(ownerPath, 'utf8')).toBe('owner notes')
  })

  test('in a git folder it is never committed into a point, listed as new, or left in place', async () => {
    const r = fresh('repo')
    git(r, 'init', '-q', '-b', 'main')
    writeFileSync(join(r, 'a.txt'), 'a\n')
    git(r, 'add', '-A')
    git(r, 'commit', '-q', '-m', 'one')
    writeFileSync(join(r, STALE), 'half a file')
    writeFileSync(join(r, OWNER_FILE), 'owner notes')
    const points = new UndoPoints(new Database(':memory:'))
    const undoDir = fresh('store')
    const s = await snapshotFolder({ folder: r, thread: 'main', turn: 'm_1', undoDir, env: gitEnv })
    if (s.state !== 'ready' || s.kind !== 'git') throw new Error('no git point')
    const names = git(r, 'ls-tree', '-r', '--name-only', s.commit).split('\n')
    expect(names).not.toContain(STALE)
    expect(names).toContain(OWNER_FILE)
    points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: 1 })
    const row = points.get('m_1')
    if (row?.state !== 'ready') throw new Error('no point')
    writeFileSync(join(r, 'made.txt'), 'new\n')
    writeFileSync(join(r, OWNER_BACKUP), 'a real backup')
    const plan = await planRestore(row, { ...trusted(), undoDir, env: gitEnv })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra.sort()).toEqual([OWNER_BACKUP, 'made.txt'])
    expect(plan.leftInPlace).toEqual([])
  })
})

// skip: root can delete in a read-only folder, so the delete cannot be made to fail there
describe.skipIf(process.getuid?.() === 0)('restore: what the result says failed', () => {
  test('a new file that could not be deleted is not "not put back"', async () => {
    const d = fresh('plain')
    writeFileSync(join(d, 'a.txt'), 'a\n')
    const { row, undoDir } = await point(d)
    writeFileSync(join(d, 'a.txt'), 'edited\n')
    mkdirSync(join(d, 'out'))
    writeFileSync(join(d, 'out', 'new.txt'), 'new\n')
    chmodSync(join(d, 'out'), 0o555) // new.txt inside cannot be removed
    try {
      const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['out/new.txt'] })
      if (!done.ok) throw new Error(done.why)
      expect(done.rewritten).toEqual(['a.txt'])
      expect(done.failed).toEqual([]) // nothing failed to come back
      expect(done.notDeleted).toEqual(['out/new.txt'])
    } finally {
      chmodSync(join(d, 'out'), 0o755)
    }
  })
})
