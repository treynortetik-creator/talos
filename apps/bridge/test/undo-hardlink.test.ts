// A file with a second name is never read into an undo point (#2111): a turn that cannot read a protected file may still
// hard-link it into its folder, and the bridge (not sandboxed) would then store the bytes where the turn can read them back.
// Known gap, not tested here: a link made after the check and before add/cp runs (FOLLOWUPS SNAPSHOT-HARDLINK-RACE).
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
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

const root = mkdtempSync(join(tmpdir(), 'talos-undo-hl-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const d = join(root, `${name}-${n++}`)
  mkdirSync(d, { recursive: true })
  return realpathSync(d)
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
  return r.stdout.trim()
}
const trusted = () => ({
  probe: async () => true,
  fsTypeOf: async () => 'apfs',
  trustCache: new Map() as TrustCache,
})

const SECRET = 'OUTSIDE-SECRET-bytes-9f3a1c7e-not-in-the-folder'
/** A file outside the folder (same file system, so it can be linked in) holding the bytes that must never be stored. */
function outsideFile(): string {
  const p = join(fresh('outside'), 'secret.key')
  writeFileSync(p, SECRET)
  return p
}

function repo(): string {
  const r = fresh('repo')
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  writeFileSync(join(r, 'kept.txt'), 'kept\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  return r
}

/** Every blob in the repo's object store, loose and packed, as text. */
function allBlobs(r: string): string[] {
  const ids = git(r, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)')
    .split('\n')
    .filter((l) => l.startsWith('blob '))
    .map((l) => l.slice(5))
  return ids.map((id) => spawnSync('git', ['cat-file', 'blob', id], { cwd: r, encoding: 'latin1', env: gitEnv }).stdout)
}

/** Whether any file under `dir` holds `text`. */
function anyFileHolds(dir: string, text: string): boolean {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (anyFileHolds(p, text)) return true
    } else if (e.isFile() && readFileSync(p).includes(text)) return true
  }
  return false
}

const snap = (folder: string, undoDir = fresh('store'), turn = 'm_1') =>
  snapshotFolder({ folder, thread: 'main', turn, undoDir, env })

async function point(folder: string) {
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = fresh('store')
  const s = await snap(folder, undoDir)
  points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: 1 })
  const row = points.get('m_1')
  if (row?.state !== 'ready') throw new Error(`no ready point: ${JSON.stringify(s)}`)
  return { row, undoDir, s }
}

describe('a git point never stores a file with a second name', () => {
  test('a link to an outside file: no blob holds its bytes, loose or packed; a normal new file is saved', async () => {
    const r = repo()
    linkSync(outsideFile(), join(r, 'x'))
    writeFileSync(join(r, 'plain.txt'), 'plain new\n')
    const s = await snap(r)
    if (s.state !== 'ready' || s.kind !== 'git') throw new Error(JSON.stringify(s))
    expect(s.linked).toEqual(['x'])
    expect(git(r, 'ls-tree', '-r', '--name-only', s.commit).split('\n')).not.toContain('x')
    expect(git(r, 'show', `${s.commit}:plain.txt`)).toBe('plain new')
    expect(allBlobs(r).some((b) => b.includes(SECRET))).toBe(false)
    git(r, 'repack', '-a', '-d', '-q')
    expect(allBlobs(r).some((b) => b.includes(SECRET))).toBe(false)
  })

  test('a tracked file that became a link keeps its old index bytes in the point', async () => {
    const r = repo()
    rmSync(join(r, 'a.txt'))
    linkSync(outsideFile(), join(r, 'a.txt'))
    const s = await snap(r)
    if (s.state !== 'ready' || s.kind !== 'git') throw new Error(JSON.stringify(s))
    expect(s.linked).toEqual(['a.txt'])
    expect(git(r, 'show', `${s.commit}:a.txt`)).toBe('a')
    expect(allBlobs(r).some((b) => b.includes(SECRET))).toBe(false)
  })

  test('a tracked file with a second name is left out too (its index entry stays, a restore leaves it alone)', async () => {
    const r = repo()
    linkSync(join(r, 'kept.txt'), join(fresh('elsewhere'), 'kept-alias'))
    const s = await snap(r)
    if (s.state !== 'ready' || s.kind !== 'git') throw new Error(JSON.stringify(s))
    expect(s.linked).toEqual(['kept.txt'])
    expect(git(r, 'show', `${s.commit}:kept.txt`)).toBe('kept')
  })

  test('two new files linked to each other in the folder are both left out (the accepted cost)', async () => {
    const r = repo()
    writeFileSync(join(r, 'one.txt'), 'twin\n')
    linkSync(join(r, 'one.txt'), join(r, 'two.txt'))
    const s = await snap(r)
    if (s.state !== 'ready' || s.kind !== 'git') throw new Error(JSON.stringify(s))
    expect([...(s.linked ?? [])].sort()).toEqual(['one.txt', 'two.txt'])
    const files = git(r, 'ls-tree', '-r', '--name-only', s.commit).split('\n')
    expect(files).not.toContain('one.txt')
    expect(files).not.toContain('two.txt')
  })

  test('2100 linked files: the point is still ready and every name is recorded', async () => {
    const r = repo()
    const out = outsideFile()
    for (let i = 0; i < 2100; i++) linkSync(out, join(r, `l${i}`))
    const { row } = await point(r)
    expect(JSON.parse(row.linked_json ?? 'null')).toHaveLength(2100)
    expect(allBlobs(r).some((b) => b.includes(SECRET))).toBe(false)
  })

  // skip: APFS refuses a name that is not valid UTF-8 (EILSEQ), so this cannot be set up on macOS
  test.skipIf(process.platform === 'darwin')(
    'a name that is not valid text, linked to an outside file: the point is ready and no object holds the bytes',
    async () => {
      const r = repo()
      linkSync(outsideFile(), Buffer.concat([Buffer.from(join(r, 'bad-')), Buffer.from([0xff, 0xfe])]))
      writeFileSync(join(r, 'plain.txt'), 'plain new\n')
      const s = await snap(r)
      if (s.state !== 'ready' || s.kind !== 'git') throw new Error(JSON.stringify(s))
      expect(git(r, 'show', `${s.commit}:plain.txt`)).toBe('plain new')
      expect(allBlobs(r).some((b) => b.includes(SECRET))).toBe(false)
    },
  )

  test('a refusal that remains is stored on the row with its why, and a plain git failure is not', () => {
    const points = new UndoPoints(new Database(':memory:'))
    const base = { kind: 'git', root: '/home/alex/p', state: 'not_saved' } as const
    points.record({
      message_id: 'm_1',
      thread_id: 'main',
      turn: 'm_1',
      snapshot: { ...base, why: 'cannot check where a file is read from on this system', show: true },
      at: 1,
    })
    points.record({
      message_id: 'm_2',
      thread_id: 'main',
      turn: 'm_2',
      snapshot: { ...base, why: 'fatal: /home/alex/p raw git text' },
      at: 1,
    })
    expect(points.get('m_1')?.why).toBe('cannot check where a file is read from on this system')
    expect(points.get('m_2')?.why).toBeNull()
  })

  test('the names are recorded on the point row', async () => {
    const r = repo()
    linkSync(outsideFile(), join(r, 'x'))
    const { row } = await point(r)
    expect(JSON.parse(row.linked_json ?? 'null')).toEqual(['x'])
  })

  test('restoring: the left-out untracked file is not offered for deletion, a linked tracked file is not rewritten, and the card data names both', async () => {
    const r = repo()
    const out = outsideFile()
    linkSync(out, join(r, 'x'))
    rmSync(join(r, 'a.txt'))
    linkSync(out, join(r, 'a.txt'))
    const { row, undoDir } = await point(r)
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra).not.toContain('x')
    expect(plan.leftInPlace).not.toContain('x')
    expect(plan.rewrite).not.toContain('a.txt')
    expect([...(plan.notSaved ?? [])].sort()).toEqual(['a.txt', 'x'])
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['x', 'a.txt'] })
    if (!done.ok) throw new Error(done.why)
    expect(done.deleted).not.toContain('x')
    expect(existsSync(join(r, 'x'))).toBe(true)
    expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe(SECRET) // the owner's linked file is untouched
    expect(readFileSync(out, 'utf8')).toBe(SECRET)
  })
})

describe('a copy point never stores a file with a second name', () => {
  const plain = () => {
    const d = fresh('plain')
    writeFileSync(join(d, 'a.txt'), 'a\n')
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, 'sub', 'b.txt'), 'b\n')
    return d
  }

  test('the bytes are nowhere under the undo dir; the other files are copied; the names are recorded', async () => {
    const d = plain()
    linkSync(outsideFile(), join(d, 'sub', 'x'))
    const store = fresh('store')
    const s = await snap(d, store)
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(s.linked).toEqual(['sub/x'])
    expect(anyFileHolds(store, SECRET)).toBe(false)
    expect(readFileSync(join(s.path, 'sub', 'b.txt'), 'utf8')).toBe('b\n')
    expect(existsSync(join(s.path, 'sub', 'x'))).toBe(false)
  })

  test('in-folder links are both left out (the accepted cost: they cannot be told from an outside link)', async () => {
    const d = plain()
    linkSync(join(d, 'a.txt'), join(d, 'a-alias'))
    const s = await snap(d)
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect([...(s.linked ?? [])].sort()).toEqual(['a-alias', 'a.txt'])
    expect(existsSync(join(s.path, 'a.txt'))).toBe(false)
    expect(existsSync(join(s.path, 'a-alias'))).toBe(false)
  })

  test('restoring: the left-out file is not offered for deletion and stays', async () => {
    const d = plain()
    linkSync(outsideFile(), join(d, 'x'))
    const { row, undoDir } = await point(d)
    writeFileSync(join(d, 'a.txt'), 'edited\n')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.rewrite).toEqual(['a.txt'])
    expect(plan.extra).not.toContain('x')
    expect(plan.leftInPlace).not.toContain('x')
    expect(plan.notSaved).toEqual(['x'])
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['x'] })
    if (!done.ok) throw new Error(done.why)
    expect(existsSync(join(d, 'x'))).toBe(true)
    expect(readFileSync(join(d, 'a.txt'), 'utf8')).toBe('a\n')
  })

  test('a plain folder with no second names is unchanged: no linked field', async () => {
    const s = await snap(plain())
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(JSON.stringify(s))
    expect(s.linked).toBeUndefined()
  })
})
