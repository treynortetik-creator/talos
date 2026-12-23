// Restore (restore.ts): put a folder back the way an undo point saw it. Files the turn edited or deleted (with Bash or
// anything else) come back; a file that is new since the point is only LISTED, and deleted only when the owner approved
// that path. Ignored files are left alone. A git folder in the middle of a rebase, merge or cherry-pick is refused, and
// HEAD, the branch, the real index, the stash and the reflog never change.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { type RunAsync, runCommandAsync } from '../src/run-command.ts'
import { UndoPoints } from '../src/undo/points.ts'
import {
  applyRestore,
  linkBack,
  planRestore,
  rootFoldsCase,
  type TrustCache,
  UNDO_DELETES,
} from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = mkdtempSync(join(tmpdir(), 'talos-undo-restore-'))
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
const bash = (cwd: string, script: string) => {
  const r = spawnSync('/bin/bash', ['-c', script], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
}
const read = (p: string) => readFileSync(p, 'utf8')

/**
 * Birth times trusted, whatever the file system the tests run on: the probe answers yes, in a memory of its own. The
 * tests of the probe itself use their own seams.
 */
const trusted = () => ({
  probe: async () => true,
  fsTypeOf: async () => 'apfs',
  trustCache: new Map() as TrustCache,
})

function repo(): string {
  const r = fresh('repo')
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, '.gitignore'), '.env\n')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  writeFileSync(join(r, 'b.txt'), 'b\n')
  mkdirSync(join(r, 'src'))
  writeFileSync(join(r, 'src', 'c.txt'), 'c\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  writeFileSync(join(r, 'notes.txt'), 'untracked before the turn\n')
  writeFileSync(join(r, '.env'), 'KEY=before\n')
  return r
}

/** Every byte that says where the owner's work stands (as in the snapshot tests). */
function gitState(r: string): Record<string, string> {
  const g = join(r, '.git')
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      const rel = relative(g, p)
      if (rel === 'objects' || rel === join('refs', 'talos')) continue
      if (e.isDirectory()) walk(p)
      else out[rel] = readFileSync(p).toString('base64')
    }
  }
  walk(g)
  return out
}

async function point(folder: string, turn = 'm_1') {
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = fresh('store')
  const s = await snapshotFolder({ folder, thread: 'main', turn, undoDir, env })
  points.record({ message_id: turn, thread_id: 'main', turn, snapshot: s, at: 1 })
  const row = points.get(turn)
  if (row?.state !== 'ready') throw new Error(`no ready point: ${JSON.stringify(s)}`)
  return { row, undoDir }
}

/** What a turn did with Bash: an edit, a deletion, a file and a folder of its own. */
const turn = (r: string) =>
  bash(
    r,
    'echo edited > a.txt; rm b.txt; rm -r src; echo turn > notes.txt; mkdir -p out/deep; echo made > out/deep/new.txt',
  )

describe('restore: a git folder', () => {
  test('edits and deletions made with Bash come back; a new file survives; ignored files are left alone', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    turn(r)
    bash(r, 'echo KEY=after > .env') // an ignored file changed
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: [] })
    expect(done.ok).toBe(true)
    expect(read(join(r, 'a.txt'))).toBe('a\n')
    expect(read(join(r, 'b.txt'))).toBe('b\n')
    expect(read(join(r, 'src', 'c.txt'))).toBe('c\n')
    expect(read(join(r, 'notes.txt'))).toBe('untracked before the turn\n')
    expect(read(join(r, 'out', 'deep', 'new.txt'))).toBe('made\n')
    expect(read(join(r, '.env'))).toBe('KEY=after\n')
  })

  test('a new file goes only when the owner approved that path, and its empty folders go with it', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    turn(r)
    writeFileSync(join(r, 'keep.txt'), 'unrelated\n')
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['out/deep/new.txt'] })
    if (!done.ok) throw new Error(done.why)
    expect(done.deleted).toEqual(['out/deep/new.txt'])
    expect(existsSync(join(r, 'out'))).toBe(false)
    expect(read(join(r, 'keep.txt'))).toBe('unrelated\n')
  })

  test('an approved path that is not a new file is never deleted', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    turn(r)
    writeFileSync(join(root, 'outside.txt'), 'outside\n')
    const done = await applyRestore(row, {
      undoDir,
      env,
      deletes: ['a.txt', '.env', '../outside.txt', join(r, 'out', 'deep', 'new.txt'), 'out'],
    })
    if (!done.ok) throw new Error(done.why)
    expect(done.deleted).toEqual([])
    expect(read(join(r, 'a.txt'))).toBe('a\n')
    expect(existsSync(join(r, '.env'))).toBe(true)
    expect(existsSync(join(root, 'outside.txt'))).toBe(true)
    expect(existsSync(join(r, 'out', 'deep', 'new.txt'))).toBe(true)
  })

  test('HEAD, the branch, the index, the stash and the reflog do not change', async () => {
    const r = repo()
    git(r, 'add', 'notes.txt') // a staged file: the real index must keep it staged
    const { row, undoDir } = await point(r)
    turn(r)
    const before = gitState(r)
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['out/deep/new.txt'] })
    expect(done.ok).toBe(true)
    expect(gitState(r)).toEqual(before)
  })

  for (const [what, make] of [
    ['a merge', (g: string) => writeFileSync(join(g, 'MERGE_HEAD'), `${'a'.repeat(40)}\n`)],
    ['a rebase', (g: string) => mkdirSync(join(g, 'rebase-merge'))],
    ['a cherry-pick', (g: string) => writeFileSync(join(g, 'CHERRY_PICK_HEAD'), `${'a'.repeat(40)}\n`)],
  ] as const)
    test(`refused in the middle of ${what}, and nothing is touched`, async () => {
      const r = repo()
      const { row, undoDir } = await point(r)
      turn(r)
      make(join(r, '.git'))
      const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['out/deep/new.txt'] })
      expect(done.ok).toBe(false)
      if (!done.ok) expect(done.why).toContain(what.replace(/^an? /, ''))
      expect(read(join(r, 'a.txt'))).toBe('edited\n')
      expect(existsSync(join(r, 'out', 'deep', 'new.txt'))).toBe(true)
    })

  test('a file and a folder that swapped places: listed as blocked, and nothing of the new one is lost', async () => {
    const r = repo()
    writeFileSync(join(r, 'out'), 'a file in the point\n')
    const { row, undoDir } = await point(r)
    bash(r, 'rm out; mkdir out; echo mine > out/mine.txt; rm -r src; echo now-a-file > src')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.blocked.sort()).toEqual(['out', 'src/c.txt'])
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: [] })
    if (!done.ok) throw new Error(done.why)
    expect(read(join(r, 'out', 'mine.txt'))).toBe('mine\n')
    expect(read(join(r, 'src'))).toBe('now-a-file\n')
    expect(read(join(r, 'a.txt'))).toBe('a\n') // the rest still comes back
  })

  test('git failing partway through writing files: the result says the restore stopped partway, never nothing changed', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    turn(r)
    const failsAfterWriting: RunAsync = async (cmd, cwd, o) => {
      const res = await runCommandAsync(cmd, cwd, o)
      return cmd.includes('checkout-index') ? { ...res, code: 1, stderr: 'error: unable to write file' } : res
    }
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: [], run: failsAfterWriting })
    expect(done).toMatchObject({ ok: false, partial: true })
    if (!done.ok) {
      expect(done.why).toContain('The restore stopped partway: check the folder')
      expect(done.mayHaveChanged?.sort()).toEqual(['a.txt', 'b.txt', 'notes.txt', 'src/c.txt'])
    }
  })

  test('an ignored .env the turn un-ignored is not new: never offered for deletion, and it survives', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    writeFileSync(join(r, '.gitignore'), '') // the turn un-ignores .env
    writeFileSync(join(r, 'made.txt'), 'new\n')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra).toEqual(['made.txt'])
    expect(plan.leftInPlace).toContain('.env')
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['.env', 'made.txt'] })
    if (!done.ok) throw new Error(done.why)
    expect(read(join(r, '.env'))).toBe('KEY=before\n')
    expect(done.deleted).toEqual(['made.txt'])
  })

  test('a point with no record of what git ignored then: nothing is offered for deletion', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    writeFileSync(join(r, 'made.txt'), 'new\n')
    const plan = await planRestore({ ...row, ignored_json: null }, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra).toEqual([])
    expect(plan.leftInPlace).toContain('made.txt')
    const done = await applyRestore(
      { ...row, ignored_json: null },
      { ...trusted(), undoDir, env, deletes: ['made.txt'] },
    )
    if (!done.ok) throw new Error(done.why)
    expect(existsSync(join(r, 'made.txt'))).toBe(true)
  })

  test('one whose file system cannot be read fails closed: nothing is deleted', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    writeFileSync(join(r, 'made.txt'), 'new\n')
    const plan = await planRestore(row, { ...trusted(), undoDir, env, fsTypeOf: async () => undefined })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra).toEqual([])
    expect(plan.noDeletes).toEqual({ why: 'fs_unproven', fs: 'unknown' })
  })

  test('cp .env x; rm .env: the only copy of the secrets is never offered, and nothing is deleted', async () => {
    const r = repo()
    const { row, undoDir } = await point(r)
    bash(r, 'cp .env x; rm .env')
    writeFileSync(join(r, 'made.txt'), 'new\n')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra).toEqual([])
    expect(plan.leftInPlace).toEqual(expect.arrayContaining(['x', 'made.txt']))
    expect(plan.noDeletes).toEqual({ why: 'ignored_gone', example: '.env' })
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['x', 'made.txt'] })
    if (!done.ok) throw new Error(done.why)
    expect(read(join(r, 'x'))).toBe('KEY=before\n')
  })
})

describe('restore: a copy', () => {
  const plain = () => {
    const d = fresh('plain')
    writeFileSync(join(d, 'a.txt'), 'a\n')
    writeFileSync(join(d, 'b.txt'), 'b\n')
    mkdirSync(join(d, 'src'))
    writeFileSync(join(d, 'src', 'c.txt'), 'c\n')
    return d
  }

  test('edits and deletions come back; a new file is listed and kept unless approved', async () => {
    const d = plain()
    const { row, undoDir } = await point(d)
    expect(row.kind).toBe('copy')
    bash(d, 'echo edited > a.txt; rm b.txt; rm -r src; mkdir out; echo made > out/new.txt; echo x > other.txt')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.rewrite).toEqual(['a.txt'])
    expect(plan.recreate.sort()).toEqual(['b.txt', 'src/c.txt'])
    expect(plan.extra.sort()).toEqual(['other.txt', 'out/new.txt'])
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['out/new.txt'] })
    if (!done.ok) throw new Error(done.why)
    expect(read(join(d, 'a.txt'))).toBe('a\n')
    expect(read(join(d, 'b.txt'))).toBe('b\n')
    expect(read(join(d, 'src', 'c.txt'))).toBe('c\n')
    expect(existsSync(join(d, 'out'))).toBe(false)
    expect(read(join(d, 'other.txt'))).toBe('x\n')
  })

  test('a folder the turn swapped for a link to somewhere else is never written through', async () => {
    const d = plain()
    const { row, undoDir } = await point(d)
    const outside = fresh('outside')
    writeFileSync(join(outside, 'c.txt'), 'OUT\n')
    bash(d, `rm -r src; ln -s ${outside} src`)
    const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes: ['src'] })
    if (!done.ok) throw new Error(done.why)
    expect(read(join(outside, 'c.txt'))).toBe('OUT\n')
    expect(done.blocked).toEqual(['src/c.txt'])
  })
})

describe('copy undo with folders it cannot read, recreate or keep linked', () => {
  // skip: root reads any folder, so a folder the owner cannot read does not exist for it
  test.skipIf(process.getuid?.() === 0)(
    'a saved file under a folder that is unreadable now: the folder is named, and nothing there is restored, offered or deleted',
    async () => {
      const d = fresh('plain')
      mkdirSync(join(d, 'locked'))
      writeFileSync(join(d, 'locked', 'inner.txt'), 'before')
      writeFileSync(join(d, 'doc.txt'), 'before')
      const { row, undoDir } = await point(d)
      writeFileSync(join(d, 'doc.txt'), 'after')
      writeFileSync(join(d, 'locked', 'made.txt'), 'new in the turn')
      chmodSync(join(d, 'locked'), 0o000)
      try {
        const plan = await planRestore(row, { ...trusted(), undoDir })
        if (!plan.ok) throw new Error(plan.why)
        expect({
          extra: plan.extra,
          blocked: plan.blocked,
          rewrite: plan.rewrite,
          unreadable: plan.unreadable,
        }).toEqual({
          extra: [],
          blocked: [],
          rewrite: ['doc.txt'],
          unreadable: ['locked'],
        })
        const done = await applyRestore(row, { ...trusted(), undoDir, deletes: ['locked/made.txt'] })
        expect(done).toMatchObject({ ok: true, deleted: [], blocked: [], unreadable: ['locked'] })
      } finally {
        chmodSync(join(d, 'locked'), 0o700)
      }
      expect({ doc: read(join(d, 'doc.txt')), made: read(join(d, 'locked', 'made.txt')) }).toEqual({
        doc: 'before',
        made: 'new in the turn',
      })
    },
  )

  test('linkBack never links through a folder that is a link now: a file outside the folder stays unlinked', async () => {
    const d = fresh('plain')
    const outside = fresh('outside')
    writeFileSync(join(outside, 'id'), 'private')
    // the folder 'sub' was swapped for a link to another folder between the copy and the link
    symlinkSync(outside, join(d, 'sub'))
    writeFileSync(join(d, 'target'), 'old')
    expect(await linkBack(d, 'sub/id', 'target')).toBe(false)
    expect({ target: read(join(d, 'target')), nlink: statSync(join(outside, 'id')).nlink }).toEqual({
      target: 'old',
      nlink: 1,
    })
  })
})

// The tmp volume's own answer: the gate for the folding tests below, and for the case-sensitive unit tests.
const tmpFolds = await rootFoldsCase(tmpdir())
