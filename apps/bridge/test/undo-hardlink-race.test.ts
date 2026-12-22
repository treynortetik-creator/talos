// The one-name check of an undo point against a name that changes around the open (#2118). A turn links a file it may not
// read into its folder and takes the link away again once the bridge has the file open, so the open descriptor alone shows
// one name. Each race is forced through the open seam of the path under test: git points and folder copy points.
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { isSameOneNameFile } from '../src/safe-open.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-hlrace-')))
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
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}
const SECRET = 'OUTSIDE-bytes-2118-never-to-be-stored'

/** Every file under `d` (links not followed) that holds `text`, as it is or zlib-inflated (a git object). */
function holding(d: string, text: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = join(d, e.name)
    if (e.isDirectory()) return holding(p, text)
    if (!e.isFile()) return []
    const b = readFileSync(p)
    let z = ''
    try {
      z = inflateSync(b).toString('latin1')
    } catch {}
    return b.toString('latin1').includes(text) || z.includes(text) ? [p] : []
  })
}

/** A link and an unlink of a spare name, until the change time has really moved (some file systems stamp it coarsely). */
function touchNames(path: string) {
  const was = statSync(path, { bigint: true }).ctimeNs
  const spare = join(fresh('spare'), 'x')
  do {
    linkSync(path, spare)
    unlinkSync(spare)
  } while (statSync(path, { bigint: true }).ctimeNs === was)
}

type Open = (path: string, flags: number) => ReturnType<typeof open>
type Hooks = { beforeRead?: (rel: string) => void; open: Open }

const KINDS = ['git', 'copy'] as const
type Kind = (typeof KINDS)[number]

function folderFor(kind: Kind): string {
  const r = fresh('work')
  writeFileSync(join(r, 'plain.txt'), 'an ordinary file\n')
  if (kind === 'git') {
    git(r, 'init', '-q', '-b', 'main')
    git(r, 'add', '-A')
    git(r, 'commit', '-q', '-m', 'one')
    writeFileSync(join(r, 'new.txt'), 'an ordinary new file\n')
  }
  return r
}

/** One point of `folder`, with the hooks wired to the seams of its kind. `stored` reads a file back from the point. */
async function point(kind: Kind, folder: string, h: Hooks) {
  const store = fresh('store')
  const s = await snapshotFolder({
    folder,
    thread: 'main',
    turn: 'm_1',
    undoDir: store,
    env,
    fresh: true,
    ...(kind === 'git'
      ? {
          ...(h.beforeRead ? { beforeRead: h.beforeRead } : {}),
          openSeams: { platform: process.platform, open: h.open },
        }
      : {
          ...(h.beforeRead ? { beforeOpen: (p: Buffer) => h.beforeRead?.(p.toString().slice(folder.length + 1)) } : {}),
          copyOpen: h.open as typeof open,
        }),
  })
  if (s.state !== 'ready') throw new Error(JSON.stringify(s))
  const stored = (rel: string): string | undefined => {
    try {
      return s.kind === 'git' ? git(folder, 'show', `${s.commit}:${rel}`) : readFileSync(join(s.path, rel), 'utf8')
    } catch {
      return undefined
    }
  }
  return { linked: s.linked ?? [], stored, store }
}

const realOpen: Open = (p, f) => open(p, f)

/** Where the outside bytes show up in what a point writes: the repository's own folder and the undo store. (The work folder
 * itself may still hold the link the turn made.) */
const leaked = (kind: Kind, folder: string, store: string) =>
  (kind === 'git' ? holding(join(folder, '.git'), SECRET) : []).concat(holding(store, SECRET))

/** A plain file under the name just taken away: the copy point then finds the same names in the folder as in its copy. */
const putBack = (kind: Kind, path: string) => {
  if (kind === 'copy') writeFileSync(path, 'a stand-in\n')
}

// the helper on its own: every condition it states, so a caller that does not look first is still covered
test('isSameOneNameFile: one regular file, one name at both looks, the same file, unchanged', () => {
  const file = join(fresh('helper'), 'f')
  writeFileSync(file, 'x')
  const st = statSync(file, { bigint: true })
  const as = (patch: Record<string, unknown>) => Object.assign(Object.create(st), patch) as typeof st
  expect(isSameOneNameFile(st, st)).toBe(true)
  for (const bad of [{ nlink: 2n }, { nlink: 0n }, { isFile: () => false }]) {
    expect(isSameOneNameFile(as(bad), st)).toBe(false)
    expect(isSameOneNameFile(st, as(bad))).toBe(false)
  }
  for (const key of ['dev', 'ino', 'ctimeNs'] as const)
    expect(isSameOneNameFile(st, as({ [key]: st[key] + 1n }))).toBe(false)
})

for (const kind of KINDS)
  describe(`${kind} point: names changed around the open`, () => {
    test('a hard link taken away right after the open: nothing is read from it, and it is named', async () => {
      const folder = folderFor(kind)
      const secret = join(fresh('outside'), 'secret.key')
      writeFileSync(secret, SECRET)
      linkSync(secret, join(folder, 'leak'))
      const p = await point(kind, folder, {
        open: async (path, flags) => {
          const fh = await open(path, flags)
          if (String(path).endsWith('/leak') && statSync(path).ino === statSync(secret).ino) {
            unlinkSync(path)
            putBack(kind, String(path))
          }
          return fh
        },
      })
      expect(leaked(kind, folder, p.store)).toEqual([])
      expect(p.linked).toEqual(['leak'])
      expect(p.stored('plain.txt')).toBe('an ordinary file\n')
    })

    // at the look the folder is a link to outside (one name there), at the open it is a real folder holding a hard link
    test('a folder that is a link at the look and holds a hard link at the open: not read, and named', async () => {
      const folder = folderFor(kind)
      const outside = fresh('outside')
      const secret = join(outside, 'leak')
      writeFileSync(secret, SECRET)
      const sub = join(folder, 'sub')
      mkdirSync(sub)
      linkSync(secret, join(sub, 'leak'))
      const held = join(fresh('held'), 'sub')
      let step = 0
      const p = await point(kind, folder, {
        beforeRead: (rel) => {
          if (rel !== 'sub/leak' || step) return
          step = 1
          renameSync(sub, held)
          unlinkSync(join(held, 'leak'))
          symlinkSync(outside, sub)
        },
        open: async (path, flags) => {
          if (step !== 1 || !String(path).endsWith('/sub/leak')) return realOpen(path, flags)
          step = 2
          unlinkSync(sub)
          renameSync(held, sub)
          touchNames(secret)
          linkSync(secret, join(sub, 'leak'))
          const fh = await open(path, flags)
          unlinkSync(join(sub, 'leak'))
          putBack(kind, join(sub, 'leak'))
          return fh
        },
      })
      expect(step).toBe(2)
      expect(leaked(kind, folder, p.store)).toEqual([])
      expect(p.linked).toEqual(['sub/leak'])
    })

    test('a file rewritten once between the look and the open is saved on the next try', async () => {
      const folder = folderFor(kind)
      const busy = join(folder, 'busy.log')
      writeFileSync(busy, 'first\n')
      let opens = 0
      const p = await point(kind, folder, {
        open: async (path, flags) => {
          if (String(path).endsWith('/busy.log') && ++opens === 1) {
            appendFileSync(busy, 'second\n')
            touchNames(busy)
          }
          return realOpen(path, flags)
        },
      })
      expect(opens).toBe(2)
      expect(p.stored('busy.log')).toBe('first\nsecond\n')
      expect(p.linked).toEqual([])
    })

    test('a file rewritten at every try is left out and named, and the point is still made', async () => {
      const folder = folderFor(kind)
      const busy = join(folder, 'busy.log')
      writeFileSync(busy, 'first\n')
      let opens = 0
      const p = await point(kind, folder, {
        open: async (path, flags) => {
          if (String(path).endsWith('/busy.log')) {
            opens++
            appendFileSync(busy, 'more\n')
            touchNames(busy)
          }
          return realOpen(path, flags)
        },
      })
      expect(opens).toBe(3)
      expect(p.linked).toEqual(['busy.log'])
      expect(p.stored('busy.log')).toBeUndefined()
      expect(p.stored('plain.txt')).toBe('an ordinary file\n')
    })
  })
