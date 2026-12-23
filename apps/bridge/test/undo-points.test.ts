// The undo_points table (points.ts): one row per owner message, saying where that message's undo point is and whether it
// can be used. Retention keeps the newest 50 git points and 10 copies per thread; a pruned point's ref or copy goes too.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UndoPoints } from '../src/undo/points.ts'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = mkdtempSync(join(tmpdir(), 'talos-undo-points-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const d = join(root, `${name}-${n++}`)
  mkdirSync(d, { recursive: true })
  return d
}
const home = fresh('home')
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home }
const gitEnv = {
  ...env,
  GIT_AUTHOR_NAME: 'Alex Example',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Example',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
}
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
  return { code: r.status, out: r.stdout.trim() }
}
const repo = () => {
  const r = fresh('repo')
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  return r
}
const db = () => new Database(':memory:')

describe('UndoPoints', () => {
  test('prune keeps the newest git points per thread and deletes the older refs', async () => {
    const pts = new UndoPoints(db())
    const r = repo()
    const store = fresh('store')
    for (const [i, thread] of [
      [1, 'main'],
      [2, 'main'],
      [3, 'other'],
      [4, 'main'],
    ] as const) {
      const s = await snapshotFolder({ folder: r, thread, turn: `m_${i}`, undoDir: store, env })
      pts.record({ message_id: `m_${i}`, thread_id: thread, turn: `m_${i}`, snapshot: s, at: i })
    }
    expect(await pts.prune('main', { undoDir: store, env, keep: { git: 2, copy: 10 } })).toBe(1)
    expect(pts.get('m_1')).toBeUndefined()
    expect(git(r, 'rev-parse', '-q', '--verify', 'refs/talos/undo/main/m_1').code).not.toBe(0)
    for (const ref of ['refs/talos/undo/main/m_2', 'refs/talos/undo/main/m_4', 'refs/talos/undo/other/m_3'])
      expect(git(r, 'rev-parse', '-q', '--verify', ref).code).toBe(0)
    expect(pts.get('m_3')).toBeDefined()
  })

  test('prune keeps the newest copies per thread and removes the older copy folders', async () => {
    const pts = new UndoPoints(db())
    const folder = fresh('plain')
    writeFileSync(join(folder, 'a.txt'), 'a\n')
    const store = fresh('store')
    const paths: string[] = []
    for (const i of [1, 2, 3]) {
      const s = await snapshotFolder({ folder, thread: 'main', turn: `m_${i}`, undoDir: store, env })
      if (s.state !== 'ready' || s.kind !== 'copy') throw new Error('expected a copy')
      paths.push(s.path)
      pts.record({ message_id: `m_${i}`, thread_id: 'main', turn: `m_${i}`, snapshot: s, at: i })
    }
    expect(await pts.prune('main', { undoDir: store, env, keep: { git: 50, copy: 1 } })).toBe(2)
    expect(paths.map((p) => existsSync(p))).toEqual([false, false, true])
    expect(pts.get('m_3')?.state).toBe('ready')
  })

  test('a copy path outside the undo store is never removed', async () => {
    const pts = new UndoPoints(db())
    const outside = fresh('outside')
    writeFileSync(join(outside, 'keep.txt'), 'keep\n')
    const store = fresh('store')
    pts.record({
      message_id: 'm_1',
      thread_id: 'main',
      turn: 'm_1',
      snapshot: { state: 'ready', kind: 'copy', root: '/x', path: outside },
      at: 1,
    })
    pts.record({
      message_id: 'm_2',
      thread_id: 'main',
      turn: 'm_2',
      snapshot: { state: 'too_large', kind: 'copy', root: '/x' },
      at: 2,
    })
    expect(await pts.prune('main', { undoDir: store, env, keep: { git: 50, copy: 1 } })).toBe(1)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
    expect(pts.get('m_1')).toBeUndefined()
  })

  test('a point shared by several messages goes only with the last row that names it', async () => {
    const pts = new UndoPoints(db())
    const r = repo()
    const store = fresh('store')
    const s = await snapshotFolder({ folder: r, thread: 'trip', turn: 'm_2', undoDir: store, env })
    pts.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_2', snapshot: s, at: 1 })
    pts.record({ message_id: 'm_2', thread_id: 'trip', turn: 'm_2', snapshot: s, at: 1 })
    const later = { state: 'too_large' as const, kind: 'git' as const, root: r }
    pts.record({ message_id: 'm_3', thread_id: 'main', turn: 'm_3', snapshot: later, at: 2 })
    pts.record({ message_id: 'm_4', thread_id: 'trip', turn: 'm_4', snapshot: later, at: 2 })
    const keep = { git: 1, copy: 1 }
    expect(await pts.prune('main', { undoDir: store, env, keep })).toBe(1)
    expect(git(r, 'rev-parse', '-q', '--verify', 'refs/talos/undo/trip/m_2').code).toBe(0) // m_2 still uses it
    expect(await pts.prune('trip', { undoDir: store, env, keep })).toBe(1)
    expect(git(r, 'rev-parse', '-q', '--verify', 'refs/talos/undo/trip/m_2').code).not.toBe(0)
  })

  test('only the copy folder of that exact point is removed: not a thread folder, not through a link', async () => {
    const pts = new UndoPoints(db())
    const store = fresh('store')
    mkdirSync(join(store, 'main', 'm_9'), { recursive: true })
    writeFileSync(join(store, 'main', 'm_9', 'x.txt'), 'x\n')
    const elsewhere = fresh('elsewhere')
    mkdirSync(join(elsewhere, 'm_2'))
    writeFileSync(join(elsewhere, 'm_2', 'keep.txt'), 'keep\n')
    symlinkSync(elsewhere, join(store, 'side'))
    const ready = (path: string) => ({ state: 'ready' as const, kind: 'copy' as const, root: '/x', path })
    pts.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: ready(join(store, 'main')), at: 1 })
    pts.record({
      message_id: 'm_2',
      thread_id: 'side',
      turn: 'm_2',
      snapshot: ready(join(store, 'side', 'm_2')),
      at: 2,
    })
    const last = { state: 'too_large' as const, kind: 'copy' as const, root: '/x' }
    pts.record({ message_id: 'm_3', thread_id: 'main', turn: 'm_3', snapshot: last, at: 3 })
    pts.record({ message_id: 'm_4', thread_id: 'side', turn: 'm_4', snapshot: last, at: 4 })
    await pts.prune('main', { undoDir: store, env, keep: { git: 1, copy: 1 } })
    await pts.prune('side', { undoDir: store, env, keep: { git: 1, copy: 1 } })
    expect(existsSync(join(store, 'main', 'm_9', 'x.txt'))).toBe(true)
    expect(existsSync(join(elsewhere, 'm_2', 'keep.txt'))).toBe(true)
  })

  // skip: root ignores directory modes, so nothing here would be read-only
  test.skipIf(process.getuid?.() === 0)(
    'pruning a copy never changes the mode of a folder a link in it points at',
    async () => {
      const { chmodSync, statSync } = await import('node:fs')
      const pts = new UndoPoints(db())
      const folder = fresh('plain')
      const undoDir = fresh('store')
      const outside = fresh('outside')
      writeFileSync(join(outside, 'keep'), 'sample')
      chmodSync(outside, 0o555)
      const sub = join(folder, 'assets')
      mkdirSync(sub)
      writeFileSync(join(sub, 'logo'), 'sample')
      symlinkSync(outside, join(sub, 'away'))
      chmodSync(sub, 0o555)
      const s = await snapshotFolder({ folder, undoDir, thread: 'main', turn: 'm_1', env })
      try {
        if (s.state !== 'ready' || s.kind !== 'copy') throw new Error('expected a saved copy')
        pts.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', at: 1, snapshot: s })
        await pts.prune('main', { undoDir, keep: { git: 0, copy: 0 } })
        expect({ row: !!pts.get('m_1'), copy: existsSync(s.path), outside: statSync(outside).mode & 0o777 }).toEqual({
          row: false,
          copy: false,
          outside: 0o555,
        })
        expect(existsSync(join(outside, 'keep'))).toBe(true)
      } finally {
        chmodSync(outside, 0o755)
        chmodSync(sub, 0o755)
        if (s.state === 'ready' && s.kind === 'copy' && existsSync(join(s.path, 'assets')))
          chmodSync(join(s.path, 'assets'), 0o755)
      }
    },
  )
})
