// A saved copy that is being cleared goes off its name in one step, before any of its files is removed. A bridge that dies half
// way (an update, a crash, a power cut) must not leave a ready row that names half a copy: a restore puts back only what that half
// holds, and takes every file it lacks for a new one. What is left of the copy is swept at the next start.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { t } from '@talos-app/testkit'
import { sweepFreshCopies, UndoPoints } from '../src/undo/points.ts'
import { applyRestore, planRestore, UNDO_DELETES } from '../src/undo/restore.ts'
import { discardPartialCopy, snapshotFolder } from '../src/undo/snapshot.ts'

setDefaultTimeout(t(60_000))
// with deletes off (as shipped) a half copy could not cost a file here, and this file would guard nothing
beforeAll(() => {
  UNDO_DELETES.on = true
})
const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-prune-cut-')))
afterAll(async () => {
  UNDO_DELETES.on = false
  await discardPartialCopy(root) // read-only folders too
})
const FILES = 3000
const count = (dir: string) => {
  try {
    return readdirSync(dir).length
  } catch {
    return -1 // gone
  }
}
const lock = (dir: string) => chmodSync(dir, 0o555)
let n = 0
/** A folder of `files` files and a read-only folder (the hardest thing to clear), its store and its database. */
function setup(files = FILES) {
  const base = join(root, `case-${n++}`)
  const folder = join(base, 'photos')
  mkdirSync(join(folder, 'ro'), { recursive: true })
  for (let i = 0; i < files; i++) writeFileSync(join(folder, `img-${i}.jpg`), `${i}`)
  writeFileSync(join(folder, 'ro', 'a'), 'a')
  lock(join(folder, 'ro'))
  const dbPath = join(base, 'history.sqlite')
  const db = new Database(dbPath)
  return { base, folder, undoDir: join(base, 'store'), dbPath, db, points: new UndoPoints(db) }
}
type Case = ReturnType<typeof setup>
async function take(c: Case, fresh = false) {
  const s = await snapshotFolder({ folder: c.folder, thread: 'main', turn: 'm_1', undoDir: c.undoDir, fresh })
  if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
  return s
}
const none = { git: 0, copy: 0 }

for (const fresh of [false, true]) {
  const kind = fresh ? 'a copy with a folder of its own' : 'a plain copy'
  describe(kind, () => {
    test('a bridge killed while it clears it: undo says it is gone and changes nothing, and the next start sweeps the rest', async () => {
      const c = setup()
      const s = await take(c, fresh)
      c.points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: Date.now() })
      const whole = count(s.path)

      // another process is the bridge: it prunes the point, and is killed as soon as the copy starts to go
      const code = `
        const { Database } = await import('bun:sqlite')
        const { UndoPoints } = await import(${JSON.stringify(join(import.meta.dir, '../src/undo/points.ts'))})
        const points = new UndoPoints(new Database(${JSON.stringify(c.dbPath)}))
        await points.prune('main', { undoDir: ${JSON.stringify(c.undoDir)}, keep: { git: 0, copy: 0 } })`
      const child = spawn(process.execPath, ['-e', code], { stdio: 'inherit' })
      const exited = new Promise<void>((res) => child.once('exit', () => res()))
      while (count(s.path) === whole && child.exitCode === null) await Bun.sleep(0)
      child.kill('SIGKILL')
      await exited

      // the files were saved since, as most editors do it (a new file moved over the old one): their birth times are new too
      for (let i = 0; i < FILES; i++) {
        writeFileSync(join(c.base, 'saving'), `${i} edited`)
        renameSync(join(c.base, 'saving'), join(c.folder, `img-${i}.jpg`))
      }
      // the bridge starts again, and the owner taps "Undo to here" on that message
      const row = c.points.get('m_1')
      if (row) {
        const seams = {
          undoDir: c.undoDir,
          probe: async () => true,
          fsTypeOf: async () => 'apfs',
          trustCache: new Map(),
        }
        const plan = await planRestore(row, seams)
        const done = await applyRestore(row, { ...seams, deletes: plan.ok ? plan.extra : [] })
        expect(count(c.folder)).toBe(FILES + 1)
        const gone = { ok: false, why: 'The saved copy is gone.' }
        expect(plan.ok ? { ok: true, extra: plan.extra.length } : plan).toEqual(gone as never)
        expect(done).toEqual(gone as never)
      }
      for (let i = 0; i < FILES; i++)
        if (readFileSync(join(c.folder, `img-${i}.jpg`), 'utf8') !== `${i} edited`) throw new Error(`img-${i} changed`)
      // what the kill left of the copy is swept at the next start, and the next prune drops the row
      await sweepFreshCopies(c.points, c.undoDir)
      expect([-1, 0]).toContain(count(dirname(s.path)))
      await c.points.prune('main', { undoDir: c.undoDir, keep: none })
      expect(c.points.get('m_1')).toBeUndefined()
      c.db.close()
    })
  })
}
