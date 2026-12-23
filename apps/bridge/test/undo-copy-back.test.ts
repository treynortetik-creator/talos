// A copy restore puts each file back by writing a temp file next to it and renaming it over the target, so a copy that
// fails leaves the file the owner has now exactly as it is, and the result says that file was not put back.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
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
import { applyRestore, type TrustCache, UNDO_DELETES } from '../src/undo/restore.ts'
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
