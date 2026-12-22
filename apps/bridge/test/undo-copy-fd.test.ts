// The fd-based copy of an undo point (#2111): what it keeps, what it leaves out, and that no bytes of a file with a second
// name are read. The swap race itself is undo-copy-race.test.ts.
import { Database } from 'bun:sqlite'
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
import { notSavedBlock } from '../src/undo/card.ts'
import { sweepFreshCopies, UndoPoints } from '../src/undo/points.ts'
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
const snap = (folder: string, extra: Record<string, unknown> = {}) =>
  snapshotFolder({ folder, thread: 'main', turn: 'm_1', undoDir: fresh('store'), env, ...extra })
const ready = async (folder: string, extra: Record<string, unknown> = {}) => {
  const s = await snap(folder, extra)
  if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
  return s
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

  // skip: APFS refuses a name that is not valid UTF-8 (EILSEQ), so this cannot be set up on macOS
  test.skipIf(process.platform === 'darwin')('a name that is not valid text is copied byte for byte', async () => {
    const d = fresh('folder')
    const odd = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9, 0xff]), Buffer.from('.txt')])
    writeFileSync(Buffer.concat([Buffer.from(`${d}/`), odd]), 'odd name')
    const s = await ready(d)
    expect(readdirSync(s.path, { encoding: 'buffer' }).some((b) => Buffer.from(b).equals(odd))).toBe(true)
  })

  test('a fifo is not copied and does not make the point fail', async () => {
    const d = fresh('folder')
    writeFileSync(join(d, 'a.txt'), 'a')
    expect(spawnSync('mkfifo', [join(d, 'pipe')]).status).toBe(0)
    const s = await ready(d)
    expect(existsSync(join(s.path, 'pipe'))).toBe(false)
    expect(readFileSync(join(s.path, 'a.txt'), 'utf8')).toBe('a')
    expect(s.linked).toBeUndefined()
  })

  test('a probe or restore temp file is never copied', async () => {
    const d = fresh('folder')
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, 'sub/.talos-restore-0123456789ab'), 'half')
    writeFileSync(join(d, '.talos-undo-probe-0123456789abcdef'), 'probe')
    writeFileSync(join(d, 'sub/real'), 'real')
    const s = await ready(d)
    expect(readdirSync(join(s.path, 'sub'))).toEqual(['real'])
    expect(readdirSync(s.path).sort()).toEqual(['sub'])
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

  test('a descriptor that does not point inside the folder is refused (Linux /proc check)', async () => {
    const d = fresh('folder')
    writeFileSync(join(d, 'x'), 'x')
    writeFileSync(join(d, 'y'), 'y')
    const s = await ready(d, { platform: 'linux', copyFdPath: () => Buffer.from('/elsewhere/file') })
    expect([...(s.linked ?? [])].sort()).toEqual(['x', 'y'])
    expect(readdirSync(s.path)).toEqual([])
  })

  test('more than 2000 files with a second name: the point is still saved, they are all named', async () => {
    const d = fresh('folder')
    const key = outsideKey()
    writeFileSync(join(d, 'plain'), 'plain')
    for (let i = 0; i < 2100; i++) linkSync(key, join(d, `l${i}`))
    const s = await ready(d)
    expect(s.linked?.length).toBe(2100)
    expect(readdirSync(s.path)).toEqual(['plain'])
  })

  // skip: APFS refuses a name that is not valid UTF-8 (EILSEQ), so this cannot be set up on macOS
  test.skipIf(process.platform === 'darwin')(
    'a file named by non-text bytes with a second name is left out, not refused',
    async () => {
      const d = fresh('folder')
      const key = outsideKey()
      linkSync(key, Buffer.concat([Buffer.from(`${d}/`), Buffer.from([0x66, 0xff, 0xfe])]) as unknown as string)
      writeFileSync(join(d, 'plain'), 'plain')
      const s = await ready(d)
      expect(s.linked?.length).toBe(1)
      expect(readdirSync(s.path)).toEqual(['plain'])
    },
  )
})

describe('the card says what was left out', () => {
  const list = (title: string, paths: string[]) =>
    `${title} (${paths.length}):\n${paths.map((p) => `  ${p}`).join('\n')}`
  test('node_modules files are one line after the owner own names', () => {
    const paths = [
      'node_modules/a/index.js',
      'apps/web/node_modules/b/x.js',
      'secrets.txt',
      ...Array.from({ length: 50 }, (_, i) => `node_modules/p/${i}.js`),
    ]
    const text = notSavedBlock(paths, list)
    expect(text).toContain('secrets.txt')
    expect(text).toContain('52 files under node_modules (installed packages, put back by an install)')
    expect(text).not.toContain('node_modules/a/index.js')
    expect(text.indexOf('secrets.txt')).toBeLessThan(text.indexOf('under node_modules'))
    expect(text).toContain('(53):')
  })
  test('only node_modules files: one line; a folder merely named like it is listed', () => {
    expect(notSavedBlock(['node_modules/a.js'], list)).toContain('1 file under node_modules')
    expect(notSavedBlock(['my_node_modules/a.js'], list)).toContain('my_node_modules/a.js')
  })
})

describe('a half-made copy a crash left', () => {
  test('is removed at start-up, in a plain thread folder and a fresh one, and a finished copy stays', async () => {
    const store = fresh('store')
    mkdirSync(join(store, 'main/m_1.part-0123abcd/sub'), { recursive: true })
    writeFileSync(join(store, 'main/m_1.part-0123abcd/sub/f'), 'half')
    chmodSync(join(store, 'main/m_1.part-0123abcd/sub'), 0o555)
    mkdirSync(join(store, 'main/m_2'), { recursive: true })
    mkdirSync(join(store, 'main/m_3.partial'), { recursive: true })
    mkdirSync(join(store, 'main.r-0123abcd/m_9.part-89abcdef'), { recursive: true })
    const removed = await sweepFreshCopies(new UndoPoints(new Database(':memory:')), store)
    expect(removed).toBe(2)
    expect(readdirSync(join(store, 'main')).sort()).toEqual(['m_2', 'm_3.partial'])
    expect(existsSync(join(store, 'main.r-0123abcd'))).toBe(false)
  })
})
