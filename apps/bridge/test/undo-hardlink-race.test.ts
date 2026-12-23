// The one-name check of an undo point against a name that changes around the open (#2118). A turn links a file it may not
// read into its folder and takes the link away again once the bridge has the file open, so the open descriptor alone shows
// one name. Each race is forced through the open seam of the path under test: git points and folder copy points.
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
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

/** Where the outside bytes show up in what a point writes: the repository's own folder and the undo store. (The work folder
 * itself may still hold the link the turn made.) */
const leaked = (kind: Kind, folder: string, store: string) =>
  (kind === 'git' ? holding(join(folder, '.git'), SECRET) : []).concat(holding(store, SECRET))

/** A plain file under the name just taken away: the copy point then finds the same names in the folder as in its copy. */
const putBack = (kind: Kind, path: string) => {
  if (kind === 'copy') writeFileSync(path, 'a stand-in\n')
}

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
  })
