// The APFS clone of a copy point (#2111): a checked file is cloned from its OPEN descriptor, and a refused clone falls back to a
// byte copy. Linux has no clone, so these go through the `clone` seam; the real fclonefileat is the @mac-only tests at the end.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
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

/** A stand-in for fclonefileat: the bytes of the open descriptor, in a file of its own (as a real clone is). */
const fakeClone = (fd: number, dest: Buffer) => {
  const size = fstatSync(fd).size // the descriptor itself: macOS has no /proc
  const b = Buffer.alloc(size)
  readSync(fd, b, 0, size, 0)
  writeFileSync(dest, b, { mode: 0o666 })
  chmodSync(dest, 0o4777) // a clone carries its file's mode, setuid too: the copy sets the saved mode over it
  utimesSync(dest, 1, 1)
}

const folderOf = (count: number) => {
  const d = fresh('folder')
  for (let i = 0; i < count; i++) writeFileSync(join(d, `f${i}.txt`), `file ${i}\n`)
  return d
}
const reset = () => {
  cloneStats.tried = cloneStats.cloned = cloneStats.copied = 0
}

// macOS ships universal and no one here can run the x86_64 clone: whatever the loader or the call does, a point is still made
// (by bytes), the loader runs once, and a call that misbehaves is never tried again in this process. Run as 'darwin' on any OS.
describe('a clone call that cannot load or misbehaves never stops a point', () => {
  const asMac = (loader: () => ((fd: number, dest: Buffer) => void) | null) => ({
    platform: 'darwin',
    arch: 'arm64',
    cloneLoader: loader,
    unlock: async () => {},
  })
  const ready = async (d: string, extra: Record<string, unknown>) => {
    const s = await snap(d, fresh('store'), extra)
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    return s
  }

  test('a loader that throws (no bun:ffi, no libSystem, no symbol): the point is made by bytes, and the loader is never run again', async () => {
    let calls = 0
    const loader = () => {
      calls++
      throw new Error('dlopen failed')
    }
    const d = folderOf(4)
    reset()
    const s = await ready(d, asMac(loader))
    expect(cloneStats).toEqual({ tried: 0, cloned: 0, copied: 4 })
    expect(readFileSync(join(s.path, 'f3.txt'), 'utf8')).toBe('file 3\n')
    await ready(d, asMac(loader))
    expect(calls).toBe(1)
  })

  test('a loader that gives nothing: bytes', async () => {
    reset()
    await ready(
      folderOf(3),
      asMac(() => null),
    )
    expect(cloneStats).toEqual({ tried: 0, cloned: 0, copied: 3 })
  })

  test('the loader runs lazily, on the first copy point, once for every later one', async () => {
    let calls = 0
    const loader = () => {
      calls++
      return fakeClone
    }
    const d = folderOf(2)
    expect(calls).toBe(0)
    reset()
    await ready(d, asMac(loader))
    await ready(d, asMac(loader))
    expect(calls).toBe(1)
    expect(cloneStats).toEqual({ tried: 4, cloned: 4, copied: 0 })
  })

  for (const [what, thrown] of [
    ['a throw from ffi itself (no errno)', () => new Error('ffi read failed')],
    ['an errno the call should never give (a wrong binding)', () => code('EFAULT')],
  ] as const) {
    test(`${what}: this point falls back to bytes, and no later point tries a clone`, async () => {
      let tries = 0
      const loader = () => () => {
        tries++
        throw thrown()
      }
      const d = folderOf(5)
      reset()
      const s = await ready(d, asMac(loader))
      expect(cloneStats).toEqual({ tried: 1, cloned: 0, copied: 5 })
      expect(readFileSync(join(s.path, 'f4.txt'), 'utf8')).toBe('file 4\n')
      await ready(d, asMac(loader))
      expect(tries).toBe(1)
    })
  }

  test('an Intel Mac never loads the clone call: every file is copied by bytes', async () => {
    let calls = 0
    const loader = () => {
      calls++
      return fakeClone
    }
    reset()
    await ready(folderOf(3), { ...asMac(loader), arch: 'x64' })
    expect(calls).toBe(0)
    expect(cloneStats).toEqual({ tried: 0, cloned: 0, copied: 3 })
  })

  test('flag:TALOS_APP_UNDO_NO_CLONE: =1 turns clones off on Apple silicon too; any other value leaves them on', async () => {
    let calls = 0
    const loader = () => {
      calls++
      return fakeClone
    }
    const d = folderOf(2)
    reset()
    await ready(d, { ...asMac(loader), env: { ...env, TALOS_APP_UNDO_NO_CLONE: '1' } })
    expect(calls).toBe(0)
    expect(cloneStats).toEqual({ tried: 0, cloned: 0, copied: 2 })
    reset()
    await ready(d, { ...asMac(loader), env: { ...env, TALOS_APP_UNDO_NO_CLONE: '0' } })
    expect(calls).toBe(1)
    expect(cloneStats).toEqual({ tried: 2, cloned: 2, copied: 0 })
  })

  test('a plain refusal (another volume, EXDEV) turns clones off for that point only: the next point tries again', async () => {
    let tries = 0
    const loader = () => () => {
      tries++
      throw code('EXDEV')
    }
    const d = folderOf(3)
    await ready(d, asMac(loader))
    await ready(d, asMac(loader))
    expect(tries).toBe(2)
  })
})

describe('a copy point clones from the checked descriptor', () => {
  test('a clone is used: every file is cloned, none is copied by bytes, and mode and time are the saved ones', async () => {
    const d = folderOf(5)
    writeFileSync(join(d, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    utimesSync(join(d, 'run.sh'), 1_600_000_000, 1_600_000_123)
    reset()
    const s = await snap(d, fresh('store'), { clone: fakeClone })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(cloneStats).toEqual({ tried: 6, cloned: 6, copied: 0 })
    expect(readFileSync(join(s.path, 'f3.txt'), 'utf8')).toBe('file 3\n')
    const st = statSync(join(s.path, 'run.sh'))
    expect(st.mode & 0o7777).toBe(0o755)
    expect(Math.floor(st.mtimeMs / 1000)).toBe(1_600_000_123)
  })

  test('a refused clone (ENOTSUP) falls back to bytes, and no later file tries a clone', async () => {
    const d = folderOf(60)
    reset()
    const s = await snap(d, fresh('store'), {
      clone: () => {
        throw code('ENOTSUP')
      },
    })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(cloneStats).toEqual({ tried: 1, cloned: 0, copied: 60 })
    expect(tree(s.path).length).toBe(60)
    expect(readFileSync(join(s.path, 'f59.txt'), 'utf8')).toBe('file 59\n')
  })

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

  test('a name the store already has is refused, never overwritten by a clone', async () => {
    const d = folderOf(1)
    const s = await snap(d, fresh('store'), {
      clone: () => {
        throw code('EEXIST')
      },
    })
    expect(s.state).not.toBe('ready')
  })

  test('a copy with clones is made removable when it finishes (#2111 fix check R1-1)', async () => {
    const d = folderOf(3)
    const unlocked: string[] = []
    const s = await snap(d, fresh('store'), {
      clone: fakeClone,
      unlock: async (dir: Buffer) => void unlocked.push(dir.toString()),
    })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(unlocked.length).toBe(1)
    expect(unlocked[0]).toContain('.part-')
  })

  test('a copy that fails after a clone is made removable before it is discarded, and no part is left (R1-1)', async () => {
    const d = folderOf(40)
    const store = fresh('store')
    const unlocked: string[] = []
    let opened = 0
    const s = await snap(d, store, {
      clone: fakeClone,
      unlock: async (dir: Buffer) => void unlocked.push(dir.toString()),
      beforeOpen: () => {
        if (++opened === 20) throw new Error('stopped')
      },
    })
    expect(s.state).not.toBe('ready')
    expect(unlocked.length).toBe(1)
    expect(tree(store).filter((p) => p.includes('.part'))).toEqual([])
  })

  test('a copy with no clone is never unlocked (nothing in it came from a clone)', async () => {
    const d = folderOf(3)
    const unlocked: string[] = []
    const s = await snap(d, fresh('store'), {
      clone: () => {
        throw code('ENOTSUP')
      },
      unlock: async (dir: Buffer) => void unlocked.push(dir.toString()),
    })
    expect(s.state).toBe('ready')
    expect(unlocked).toEqual([])
  })

  test('a clone of a file the bridge may read once but not again (mode 200) still gets its saved mode and time', async () => {
    const d = folderOf(1)
    writeFileSync(join(d, 'wo.txt'), 'write only\n')
    utimesSync(join(d, 'wo.txt'), 1_600_000_000, 1_600_000_456)
    const s = await snap(d, fresh('store'), {
      clone: fakeClone,
      beforeOpen: (p: Buffer) => {
        if (p.toString().endsWith('wo.txt')) chmodSync(join(d, 'wo.txt'), 0o600)
      },
      unlock: async (dir: Buffer) => {
        // the real unlock runs first; here a clone left unreadable stands in for one whose mode refuses our open
        chmodSync(join(dir.toString(), 'wo.txt'), 0o200)
      },
    })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    const st = statSync(join(s.path, 'wo.txt'))
    expect(st.mode & 0o7777).toBe(0o600)
    expect(Math.floor(st.mtimeMs / 1000)).toBe(1_600_000_456)
  })

  test('a store reached through a link (macOS /var, a linked home) still takes clones: our own store path is not refused (Lemnos 12-21)', async () => {
    const d = folderOf(3)
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, 'sub', 'b.txt'), 'b\n')
    const linked = join(root, `linked-store-${n++}`)
    symlinkSync(fresh('real-store'), linked)
    reset()
    const s = await snap(d, linked, { clone: fakeClone })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(cloneStats).toEqual({ tried: 4, cloned: 4, copied: 0 })
    expect(readFileSync(join(s.path, 'sub', 'b.txt'), 'utf8')).toBe('b\n')
  })

  test('a file with a second name is neither cloned nor copied, and its bytes are nowhere under the store', async () => {
    const d = folderOf(2)
    const outside = join(fresh('outside'), 'key')
    writeFileSync(outside, SECRET)
    linkSync(outside, join(d, 'linked'))
    reset()
    const store = fresh('store')
    const s = await snap(d, store, { clone: fakeClone })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(cloneStats.tried).toBe(2)
    expect(existsSync(join(s.path, 'linked'))).toBe(false)
    expect(tree(store).some((p) => readFileSync(p).includes(SECRET))).toBe(false)
  })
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
