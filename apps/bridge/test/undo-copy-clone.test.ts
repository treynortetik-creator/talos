// The APFS clone of a copy point (#2111): a checked file is cloned from its OPEN descriptor, and a refused clone falls back to a
// byte copy. Linux has no clone, so these go through the `clone` seam; the real fclonefileat is the @mac-only tests at the end.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'
import { cloneStats } from '../src/undo/snapshot-copy.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = mkdtempSync(join(tmpdir(), 'talos-undo-clone-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const d = join(root, `${name}-${n++}`)
  mkdirSync(d, { recursive: true })
  return realpathSync(d)
}
const home = fresh('home')
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home }
const SECRET = 'CLONE-SECRET-bytes-77aa11-not-in-the-folder'
const snap = (folder: string, store: string, extra: Record<string, unknown> = {}) =>
  snapshotFolder({ folder, thread: 'main', turn: 'm_1', undoDir: store, env, ...extra })
const tree = (d: string): string[] =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(join(d, e.name)) : [join(d, e.name)]))
const code = (c: string) => Object.assign(new Error(c), { code: c })

const folderOf = (count: number) => {
  const d = fresh('folder')
  for (let i = 0; i < count; i++) writeFileSync(join(d, `f${i}.txt`), `file ${i}\n`)
  return d
}
const reset = () => {
  cloneStats.tried = cloneStats.cloned = cloneStats.copied = 0
}

describe('a copy point clones from the checked descriptor', () => {
  test('a clone that fails after leaving a file does not give a wrong point: the point is refused and no part is left', async () => {
    const d = folderOf(1)
    const store = fresh('store')
    const s = await snap(d, store, {
      clone: (_fd: number, dest: Buffer) => {
        writeFileSync(dest, 'half')
        throw code('EXDEV')
      },
    })
    expect(s.state).not.toBe('ready')
    expect(tree(store).filter((p) => p.includes('.part'))).toEqual([])
  })
})

test('flag:TALOS_APP_UNDO_NO_CLONE=1 turns clones off; any other value leaves them on', async () => {
  let loads = 0
  const cloneLoader = () => {
    loads++
    return null
  }
  for (const v of ['1', '0']) {
    const on = { platform: 'darwin', arch: 'arm64', cloneLoader, env: { ...env, TALOS_APP_UNDO_NO_CLONE: v } }
    expect((await snap(folderOf(1), fresh('store'), on)).state).toBe('ready')
    expect(loads).toBe(v === '1' ? 0 : 1)
  }
})

describe('the real fclonefileat', () => {
  // skip: fclonefileat is macOS only; this has never run on Linux (the tests above stand in for it there)
  test.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64' || process.env.TALOS_APP_UNDO_NO_CLONE === '1')(
    '@mac-only a real clone has the same bytes, and the clone path was taken',
    async () => {
      const d = folderOf(4)
      mkdirSync(join(d, 'sub'))
      writeFileSync(join(d, 'sub/ro.txt'), 'read only\n', { mode: 0o444 })
      const outside = join(fresh('outside'), 'key')
      writeFileSync(outside, SECRET)
      linkSync(outside, join(d, 'linked'))
      reset()
      const store = fresh('store')
      const s = await snap(d, store)
      if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
      expect(cloneStats.cloned).toBe(5)
      expect(cloneStats.copied).toBe(0)
      expect(readFileSync(join(s.path, 'f2.txt'), 'utf8')).toBe('file 2\n')
      expect(statSync(join(s.path, 'sub/ro.txt')).mode & 0o777).toBe(0o444)
      expect(tree(store).some((p) => readFileSync(p).includes(SECRET))).toBe(false)
    },
  )
})
