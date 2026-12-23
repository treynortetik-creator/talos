// Undo points (snapshot.ts): what a folder looked like before a turn ran. A git folder gets a commit under refs/talos/undo
// built from a temporary index, and the owner's HEAD, branch, index, stash and reflog stay byte for byte as they were.
// Any other folder (or git missing) gets a copy under the Talos home, capped in size.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { NAMES_DIFFER, snapshotFolder } from '../src/undo/snapshot.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = mkdtempSync(join(tmpdir(), 'talos-undo-snap-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const d = join(root, `${name}-${n++}`)
  mkdirSync(d, { recursive: true })
  return d
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alex Example',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Example',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
}
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

/** Every byte under .git except new objects and our own refs: HEAD, refs, index, stash, reflogs, config, hooks, locks. */
function gitState(repo: string): Record<string, string> {
  const g = join(repo, '.git')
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
  out['stash list'] = git(repo, 'stash', 'list')
  out.branch = git(repo, 'symbolic-ref', '-q', 'HEAD')
  return out
}

/** A repo with a commit, a stash, a staged edit, an unstaged edit, an untracked file and an ignored one. */
function busyRepo(): string {
  const r = fresh('repo')
  git(r, 'init', '-q', '-b', 'main')
  git(r, 'config', 'core.logAllRefUpdates', 'always') // a reflog for every ref, ours included, if we let one be written
  writeFileSync(join(r, '.gitignore'), '.env\n')
  writeFileSync(join(r, 'a.txt'), 'one\n')
  writeFileSync(join(r, 'b.txt'), 'bee\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'first')
  writeFileSync(join(r, 'a.txt'), 'stashed\n')
  git(r, 'stash', '-q')
  writeFileSync(join(r, 'a.txt'), 'staged\n')
  git(r, 'add', 'a.txt')
  writeFileSync(join(r, 'b.txt'), 'unstaged\n')
  writeFileSync(join(r, 'new.txt'), 'untracked\n')
  writeFileSync(join(r, '.env'), 'SECRET=1\n')
  return r
}

/** The snapshot reads global git config from HOME: point it at an empty one so the owner's settings cannot change a result. */
const home = fresh('home')
const snap = (o: Parameters<typeof snapshotFolder>[0]) =>
  snapshotFolder({ env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, ...o })

const showFile = (repo: string, commit: string, path: string) => git(repo, 'show', `${commit}:${path}`)
const treeFiles = (repo: string, commit: string) => git(repo, 'ls-tree', '-r', '--name-only', commit).split('\n')

describe('snapshotFolder: a git folder', () => {
  test('saves the working tree (untracked included, ignored left out) under refs/talos/undo', async () => {
    const repo = busyRepo()
    const head = git(repo, 'rev-parse', 'HEAD')
    const s = await snap({ folder: repo, thread: 'main', turn: 'm_01', undoDir: fresh('store') })
    expect(s.state).toBe('ready')
    if (s.state !== 'ready' || s.kind !== 'git') throw new Error('expected a git point')
    expect(s.ref).toBe('refs/talos/undo/main/m_01')
    expect(git(repo, 'rev-parse', s.ref)).toBe(s.commit)
    expect(git(repo, 'rev-parse', `${s.commit}^`)).toBe(head)
    expect(showFile(repo, s.commit, 'a.txt')).toBe('staged')
    expect(showFile(repo, s.commit, 'b.txt')).toBe('unstaged')
    expect(showFile(repo, s.commit, 'new.txt')).toBe('untracked')
    expect(treeFiles(repo, s.commit)).not.toContain('.env')
  })

  test('never changes HEAD, the branch, the index, the stash or the reflog', async () => {
    const repo = busyRepo()
    const before = gitState(repo)
    const status = git(repo, 'status', '--porcelain')
    const s = await snap({ folder: repo, thread: 'main', turn: 'm_02', undoDir: fresh('store') })
    expect(s.state).toBe('ready')
    expect(gitState(repo)).toEqual(before)
    expect(git(repo, 'status', '--porcelain')).toBe(status)
    expect(existsSync(join(repo, '.git', 'logs', 'refs', 'talos'))).toBe(false)
  })

  test("the owner's git hooks do not run", async () => {
    const repo = busyRepo()
    const marker = join(repo, '..', `hook-ran-${n++}`)
    for (const h of ['post-index-change', 'reference-transaction', 'pre-commit', 'post-commit']) {
      writeFileSync(join(repo, '.git', 'hooks', h), `#!/bin/sh\necho ${h} >> ${marker}\n`, { mode: 0o755 })
    }
    const before = gitState(repo)
    const s = await snap({ folder: repo, thread: 'main', turn: 'm_21', undoDir: fresh('store') })
    expect(s.state).toBe('ready')
    expect(existsSync(marker)).toBe(false)
    expect(gitState(repo)).toEqual(before)
  })

  test('untracked files over the size cap: too_large, and no ref or object is written', async () => {
    const repo = busyRepo()
    writeFileSync(join(repo, 'big.bin'), Buffer.alloc(4096, 7))
    const objectsBefore = git(repo, 'count-objects', '-v')
    const before = gitState(repo)
    const s = await snap({
      folder: repo,
      thread: 'main',
      turn: 'm_30',
      undoDir: fresh('store'),
      limits: { bytes: 1024 },
    })
    expect(s).toMatchObject({ state: 'too_large', kind: 'git' })
    expect(git(repo, 'for-each-ref', 'refs/talos')).toBe('')
    expect(git(repo, 'count-objects', '-v')).toBe(objectsBefore)
    expect(gitState(repo)).toEqual(before)
  })

  for (const [what, ignore, folder] of [
    ['the folder itself', 'sub/\n', 'sub'],
    ['a parent folder', 'build/\n', 'build/x'],
  ] as const)
    test(`a folder git ignores (${what}) is copied instead, never a git point that holds none of it`, async () => {
      const repo = busyRepo()
      writeFileSync(join(repo, '.gitignore'), `.env\n${ignore}`)
      mkdirSync(join(repo, folder), { recursive: true })
      writeFileSync(join(repo, folder, 'work.txt'), 'work\n')
      const store = fresh('store')
      const s = await snap({ folder: join(repo, folder), thread: 'main', turn: 'm_37', undoDir: store })
      if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(`expected a copy, got ${JSON.stringify(s)}`)
      expect(readFileSync(join(s.path, 'work.txt'), 'utf8')).toBe('work\n')
      expect(git(repo, 'for-each-ref', 'refs/talos')).toBe('')
    })

  test('an aborted snapshot reports not_saved and leaves no ref', async () => {
    const repo = busyRepo()
    const ac = new AbortController()
    ac.abort()
    const s = await snap({
      folder: repo,
      thread: 'main',
      turn: 'm_07',
      undoDir: fresh('store'),
      signal: ac.signal,
    })
    expect(s.state).toBe('not_saved')
    expect(
      spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/talos/undo/main/m_07'], { cwd: repo }).status,
    ).not.toBe(0)
  })
})

describe('snapshotFolder: a folder that is not git', () => {
  const plain = () => {
    const d = fresh('plain')
    writeFileSync(join(d, 'a.txt'), 'a\n')
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, 'sub', 'b.txt'), 'b\n')
    return d
  }

  test("a copy that does not hold exactly the folder's names (A.txt and a.txt on a case-insensitive disk) is not saved", async () => {
    const d = plain()
    // a folder on a case-sensitive volume copied onto a case-insensitive one keeps one name of A.txt and a.txt. This
    // test disk may be either, so the folder holds A.txt and a stand-in for a.txt, and the copy loses the stand-in
    writeFileSync(join(d, 'A.txt'), 'upper\n')
    writeFileSync(join(d, 'a.txt.lower'), 'lower\n')
    const store = fresh('store')
    const s = await snap({
      folder: d,
      thread: 'main',
      turn: 'm_11',
      undoDir: store,
      afterCopy: (part) => rmSync(join(part, 'a.txt.lower')),
    })
    expect(s).toMatchObject({ state: 'not_saved', kind: 'copy', why: NAMES_DIFFER })
    expect(readdirSync(join(store, 'main'))).toEqual([]) // neither the copy nor its .part is left
  })

  test('names that cannot be compared (a folder unreadable after the copy): not saved, and no copy is left', async () => {
    const d = plain()
    const store = fresh('store')
    try {
      const s = await snap({
        folder: d,
        thread: 'main',
        turn: 'm_13',
        undoDir: store,
        afterCopy: () => chmodSync(join(d, 'sub'), 0o000),
      })
      expect(s).toMatchObject({ state: 'not_saved', kind: 'copy' })
      expect(s.state === 'not_saved' && s.why).not.toBe(NAMES_DIFFER)
      expect(readdirSync(join(store, 'main'))).toEqual([])
    } finally {
      chmodSync(join(d, 'sub'), 0o755)
    }
  })

  test('is copied under the undo store', async () => {
    const d = plain()
    const store = fresh('store')
    const s = await snap({ folder: d, thread: 'main', turn: 'm_10', undoDir: store })
    if (s.state !== 'ready' || s.kind !== 'copy') throw new Error(`expected a copy, got ${JSON.stringify(s)}`)
    expect(s.path).toBe(join(store, 'main', 'm_10'))
    expect(readFileSync(join(s.path, 'a.txt'), 'utf8')).toBe('a\n')
    expect(readFileSync(join(s.path, 'sub', 'b.txt'), 'utf8')).toBe('b\n')
    writeFileSync(join(d, 'a.txt'), 'changed\n')
    expect(readFileSync(join(s.path, 'a.txt'), 'utf8')).toBe('a\n') // a clone, not a link
  })

  test('over the size cap: too_large', async () => {
    const d = plain()
    writeFileSync(join(d, 'big.bin'), Buffer.alloc(4096))
    const s = await snap({
      folder: d,
      thread: 'main',
      turn: 'm_13',
      undoDir: fresh('store'),
      limits: { bytes: 1024 },
    })
    expect(s.state).toBe('too_large')
  })

  test('the copy is private to the owner', async () => {
    const d = plain()
    const store = fresh('store')
    const s = await snap({ folder: d, thread: 'main', turn: 'm_15', undoDir: store })
    expect(s.state).toBe('ready')
    expect(statSync(store).mode & 0o777).toBe(0o700)
    expect(statSync(join(store, 'main')).mode & 0o777).toBe(0o700)
  })
})
