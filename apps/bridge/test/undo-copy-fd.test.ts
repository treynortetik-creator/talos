// The fd-based copy of an undo point (#2111): what it keeps, what it leaves out, and that no bytes of a file with a second
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = mkdtempSync(join(tmpdir(), 'talos-undo-fd-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const d = join(root, `${name}-${n++}`)
  mkdirSync(d, { recursive: true })
  return realpathSync(d)
}
const home = fresh('home')
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home }
const SECRET = 'FD-SECRET-bytes-31c0de-not-in-the-folder'
const outsideKey = () => {
  const p = join(fresh('outside'), 'key')
  writeFileSync(p, SECRET, { mode: 0o600 })
  return p
}

describe('what a copy point keeps', () => {
  test('bytes, file modes, modification times, folder modes, empty folders, and a link as a link (never followed)', async () => {
    const d = fresh('folder')
    mkdirSync(join(d, 'sub/empty'), { recursive: true })
    writeFileSync(join(d, 'sub/run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(join(d, 'sub/ro.txt'), 'read only\n', { mode: 0o444 })
    utimesSync(join(d, 'sub/run.sh'), 1_600_000_000, 1_600_000_123)
    const target = fresh('elsewhere')
    writeFileSync(join(target, 'private.txt'), SECRET)
    symlinkSync(target, join(d, 'dirlink'))
    symlinkSync(join(target, 'private.txt'), join(d, 'filelink'))
    mkdirSync(join(d, 'locked'))
    writeFileSync(join(d, 'locked/f'), 'in a read-only folder')
    chmodSync(join(d, 'locked'), 0o555)
    const store = fresh('store')
    try {
      const s = await snapshotFolder({ folder: d, thread: 'main', turn: 'm_1', undoDir: store, env })
      if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
      const at = (p: string) => join(s.path, p)
      expect(readFileSync(at('sub/run.sh'), 'utf8')).toBe('#!/bin/sh\n')
      expect(lstatSync(at('sub/run.sh')).mode & 0o777).toBe(0o755)
      expect(lstatSync(at('sub/ro.txt')).mode & 0o777).toBe(0o444)
      expect(lstatSync(at('sub/run.sh')).mtimeMs).toBe(1_600_000_123_000)
      expect(lstatSync(at('sub/empty')).isDirectory()).toBe(true)
      expect(lstatSync(at('locked')).mode & 0o777).toBe(0o555)
      expect(readFileSync(at('locked/f'), 'utf8')).toBe('in a read-only folder')
      expect(lstatSync(at('dirlink')).isSymbolicLink()).toBe(true)
      expect(readlinkSync(at('dirlink'))).toBe(target)
      expect(readlinkSync(at('filelink'))).toBe(join(target, 'private.txt'))
      expect(s.linked).toBeUndefined()
    } finally {
      chmodSync(join(d, 'locked'), 0o755)
      for (const e of readdirSync(store)) chmodSync(join(store, e, 'm_1', 'locked'), 0o755)
    }
  })
})

describe('what a copy point leaves out, and never reads', () => {
  test('a file swapped for a link to an outside file between the walk and the open: left out, bytes nowhere', async () => {
    const d = fresh('folder')
    const key = outsideKey()
    writeFileSync(join(d, 'x'), 'decoy')
    writeFileSync(join(d, 'y'), 'plain')
    const store = fresh('store')
    const s = await snapshotFolder({
      folder: d,
      thread: 'main',
      turn: 'm_1',
      undoDir: store,
      env,
      beforeOpen: (p) => {
        if (p.toString().endsWith('/x')) {
          rmSync(join(d, 'x'))
          linkSync(key, join(d, 'x'))
        }
      },
    })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(s.linked).toEqual(['x'])
    expect(existsSync(join(s.path, 'x'))).toBe(false)
    expect(readFileSync(join(s.path, 'y'), 'utf8')).toBe('plain')
    expect(spawnSync('grep', ['-rl', SECRET, store]).stdout.toString()).toBe('')
  })
})
