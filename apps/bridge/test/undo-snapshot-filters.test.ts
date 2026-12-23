// An undo point never runs a command the repository's config or attributes name (#2107): a sandboxed turn can write
// .git/config, .gitattributes and .git/info/attributes, and the bridge (not sandboxed) takes the next point.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCommandAsync } from '../src/run-command.ts'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'
import { O_NOFOLLOW_ANY } from '../src/undo/snapshot-stage.ts'

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = mkdtempSync(join(tmpdir(), 'talos-undo-filters-'))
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
/** A file's bytes as the point stores them (a restore copies this blob out). */
const blob = (repo: string, commit: string, path: string): Buffer => {
  const r = spawnSync('git', ['cat-file', 'blob', `${commit}:${path}`], { cwd: repo, env: gitEnv, maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(`cat-file ${path}: ${String(r.stderr)}`)
  return r.stdout
}
const home = fresh('home')
const snap = (o: Omit<Parameters<typeof snapshotFolder>[0], 'undoDir'>) =>
  snapshotFolder({ env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, undoDir: fresh('store'), ...o })

const BODY: Record<string, Buffer> = {
  'notes.txt': Buffer.from('alpha\r\nbeta\n'),
  'data/ledger.csv': Buffer.from('a,1\nb,2\n'),
  'doc.md': Buffer.from('# title\n'),
  'blob.dat': Buffer.from([0, 1, 2, 255, 254, 13, 10]),
  'plain.bin': Buffer.from('keep me\n'),
}

function repoWithFiles(): string {
  const r = fresh('repo')
  git(r, 'init', '-q', '-b', 'main')
  for (const [p, b] of Object.entries(BODY)) {
    mkdirSync(join(r, p, '..'), { recursive: true })
    writeFileSync(join(r, p), b)
  }
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'first')
  return r
}

/** What a turn writes: filters, a promisor remote and an ssh command in .git/config, attributes in two places. Each command marks a file. */
function plant(repo: string, marks: string) {
  const m = (name: string) => `touch ${join(marks, name)}`
  appendFileSync(
    join(repo, '.git', 'config'),
    [
      '[filter "x"]',
      `\tclean = ${m('clean')}`,
      `\tsmudge = ${m('smudge')}`,
      '\trequired = true',
      '[filter "y"]',
      `\tprocess = ${m('process')}`,
      '\trequired = false',
      '[diff "z"]',
      `\ttextconv = ${m('textconv')}`,
      '[core]',
      `\tfsmonitor = ${m('fsmonitor')}`,
      `\tsshCommand = ${m('ssh')}`,
      '[remote "origin"]',
      '\turl = ssh://git@example.com/none.git',
      '\tpromisor = true',
      '\tpartialclonefilter = blob:none',
      '[extensions]',
      '\tpartialclone = origin',
      '',
    ].join('\n'),
  )
  mkdirSync(join(repo, '.git', 'info'), { recursive: true })
  appendFileSync(join(repo, '.git', 'info', 'attributes'), '*.csv filter=y diff=z\n*.md filter=x diff=z\n* filter=x\n')
  appendFileSync(join(repo, '.gitattributes'), '*.txt filter=x diff=z\n*.dat filter=y diff=z\n* filter=x\n')
}

describe('an undo point runs nothing the repository names', () => {
  test('filters, textconv, fsmonitor, a promisor remote and sshCommand planted after a point never run at the next one', async () => {
    const repo = repoWithFiles()
    const marks = fresh('marks')
    const first = await snap({ folder: repo, thread: 'main', turn: 'm_1' })
    expect(first.state).toBe('ready')
    plant(repo, marks)
    // the turn edits tracked files (a stat change that makes git run clean), and adds untracked ones
    writeFileSync(join(repo, 'notes.txt'), 'alpha\r\nGAMMA\n')
    writeFileSync(join(repo, 'data', 'ledger.csv'), 'a,1\nb,3\n')
    writeFileSync(join(repo, 'fresh.dat'), Buffer.from([9, 8, 7, 0]))
    writeFileSync(join(repo, 'fresh.md'), 'new\n')
    const next = await snap({ folder: repo, thread: 'main', turn: 'm_2' })
    expect(readdirSync(marks)).toEqual([])
    if (next.state !== 'ready' || next.kind !== 'git')
      throw new Error(`expected a git point, got ${JSON.stringify(next)}`)
    expect(blob(repo, next.commit, 'notes.txt')).toEqual(Buffer.from('alpha\r\nGAMMA\n'))
    expect(blob(repo, next.commit, 'data/ledger.csv')).toEqual(Buffer.from('a,1\nb,3\n'))
    expect(blob(repo, next.commit, 'fresh.dat')).toEqual(Buffer.from([9, 8, 7, 0]))
    expect(blob(repo, next.commit, 'fresh.md')).toEqual(Buffer.from('new\n'))
    // untouched tracked files keep their exact bytes too
    expect(blob(repo, next.commit, 'blob.dat')).toEqual(BODY['blob.dat'] as Buffer)
    expect(blob(repo, next.commit, 'plain.bin')).toEqual(BODY['plain.bin'] as Buffer)
    expect(readdirSync(marks)).toEqual([])
  })

  test('a file touched (same bytes, newer stat) under a planted filter is not run through it', async () => {
    const repo = repoWithFiles()
    const marks = fresh('marks')
    plant(repo, marks)
    await Bun.sleep(1100) // timing-ok: the touch must land in a later second than the index, a clock fact
    const now = new Date()
    for (const p of Object.keys(BODY)) {
      appendFileSync(join(repo, p), '')
      // same bytes, new mtime
      const { utimesSync } = await import('node:fs')
      utimesSync(join(repo, p), now, now)
    }
    const s = await snap({ folder: repo, thread: 'main', turn: 'm_1' })
    expect(readdirSync(marks)).toEqual([])
    if (s.state !== 'ready' || s.kind !== 'git') throw new Error('expected a git point')
    for (const [p, b] of Object.entries(BODY)) expect(blob(repo, s.commit, p)).toEqual(b)
  })
})

const SECRET = 'TOP-SECRET-BYTES\n'
/** Every blob a point holds, to look for bytes that must not be in it. */
const leaks = (repo: string, commit: string): string[] =>
  git(repo, 'ls-tree', '-r', commit)
    .split('\n')
    .filter((l) => / blob /.test(l))
    .map((l) => l.split('\t')[1] as string)
    .filter((p) => blob(repo, commit, p).includes(SECRET))
/** Secrets outside the folder, and a repo whose files a turn is about to swap for links to them. */
function swapSetup() {
  const outside = fresh('outside')
  const secret = join(outside, 'secret')
  writeFileSync(secret, SECRET)
  mkdirSync(join(outside, 'dir'))
  writeFileSync(join(outside, 'dir', 'ledger.csv'), SECRET)
  const repo = repoWithFiles()
  writeFileSync(join(repo, 'notes.txt'), 'edited\n') // tracked and changed
  writeFileSync(join(repo, 'data', 'ledger.csv'), 'a,1\nb,9\n') // tracked and changed, in a folder
  writeFileSync(join(repo, 'fresh.txt'), 'new\n') // untracked
  const swapFiles = () => {
    for (const p of ['notes.txt', 'fresh.txt']) {
      unlinkSync(join(repo, p))
      symlinkSync(secret, join(repo, p))
    }
    renameSync(join(repo, 'data'), join(repo, 'data.moved'))
    symlinkSync(join(outside, 'dir'), join(repo, 'data'))
  }
  return { repo, swapFiles }
}

describe('a file swapped for a link is never read through it (#2107 R1-1)', () => {
  test('swapped after the bytes are stored, before the index is built: the point holds no byte of the outside file', async () => {
    const { repo, swapFiles } = swapSetup()
    let swapped = false
    const run: typeof runCommandAsync = async (argv, cwd, opts) => {
      if (argv.includes('update-index') && !swapped) {
        swapped = true
        swapFiles()
      }
      return runCommandAsync(argv, cwd, opts)
    }
    const s = await snap({ folder: repo, thread: 'main', turn: 'm_1', run })
    expect(swapped).toBe(true)
    if (s.state === 'ready' && s.kind === 'git') expect(leaks(repo, s.commit)).toEqual([])
  })

  test('swapped between the look and the read: refused, the point holds no byte of the outside file', async () => {
    const { repo, swapFiles } = swapSetup()
    const seen: string[] = []
    let swapped = false
    const s = await snap({
      folder: repo,
      thread: 'main',
      turn: 'm_1',
      beforeRead: (p: string) => {
        seen.push(p)
        if (!swapped) {
          swapped = true
          swapFiles()
        }
      },
    } as Parameters<typeof snap>[0])
    expect(seen.length).toBeGreaterThan(0) // the read happened, and the swap with it
    if (s.state === 'ready' && s.kind === 'git') {
      expect(leaks(repo, s.commit)).toEqual([])
      // what is a link now is stored as the link, not as the file it names
      expect(git(repo, 'ls-tree', s.commit, 'fresh.txt')).toStartWith('120000')
    }
  })
})

/** Every object in the repository, as raw bytes (loose or packed): to look for bytes that must not be anywhere in it. */
const allObjects = (repo: string): Buffer => {
  const r = spawnSync('git', ['cat-file', '--batch-all-objects', '--batch'], {
    cwd: repo,
    env: gitEnv,
    maxBuffer: 1 << 28,
  })
  if (r.status !== 0) throw new Error(`cat-file: ${String(r.stderr)}`)
  return r.stdout
}

describe('git never reads a copy by name, and the object store holds exactly the bytes read (#2107 R2-2)', () => {
  test('a session that owns TMPDIR has nothing to swap: no spool, no outside byte in any object', async () => {
    const { repo, swapFiles } = swapSetup()
    const secret = join(fresh('keep'), 'secret')
    writeFileSync(secret, SECRET)
    const attacker = fresh('attacker-tmp')
    const was = process.env.TMPDIR
    process.env.TMPDIR = attacker
    const seen: string[] = []
    const swapTree = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name.startsWith('talos-undo-')) continue // the temporary index: not an object, and not what this test is about
        const at = join(d, e.name)
        seen.push(at)
        if (e.isDirectory()) swapTree(at)
        else {
          unlinkSync(at)
          symlinkSync(secret, at)
        }
      }
    }
    const run: typeof runCommandAsync = async (argv, cwd, opts) => {
      swapTree(attacker) // whatever the bridge keeps in TMPDIR, every time git is about to run
      return runCommandAsync(argv, cwd, opts)
    }
    try {
      const s = await snap({ folder: repo, thread: 'main', turn: 'm_1', run })
      expect(s.state).toBe('ready')
      expect(seen).toEqual([])
      expect(allObjects(repo).includes(SECRET)).toBe(false)
      void swapFiles
    } finally {
      if (was === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = was
    }
  })

  // skip: Linux only: macOS opens with O_NOFOLLOW_ANY and never asks where a descriptor points
  test.skipIf(process.platform !== 'linux')(
    'an fd that points outside the folder is never stored, and the file is left out of a ready point',
    async () => {
      const repo = repoWithFiles()
      writeFileSync(join(repo, 'notes.txt'), 'UNIQUE-OUTSIDE-CHECK-BYTES\n')
      let asked = 0
      const s = await snap({
        folder: repo,
        thread: 'main',
        turn: 'm_1',
        fdPath: () => {
          asked++
          return '/home/alex/elsewhere/notes.txt'
        },
      } as Parameters<typeof snap>[0])
      expect(asked).toBeGreaterThan(0)
      expect(s.state === 'ready' && s.kind === 'git' ? s.linked : s).toEqual(['notes.txt'])
      expect(allObjects(repo).includes('UNIQUE-OUTSIDE-CHECK-BYTES')).toBe(false)
    },
  )

  test.if(process.platform === 'darwin')(
    '@mac-only a file under a folder that is a link is refused by open (ELOOP), and its bytes are not stored',
    async () => {
      const outside = fresh('outside')
      writeFileSync(join(outside, 'f.txt'), 'UNIQUE-VIA-LINKED-PARENT\n')
      const dir = fresh('linkparent')
      symlinkSync(outside, join(dir, 'sub'))
      let code: string | undefined
      try {
        closeSync(openSync(join(dir, 'sub', 'f.txt'), constants.O_RDONLY | O_NOFOLLOW_ANY))
      } catch (e) {
        code = (e as NodeJS.ErrnoException).code
      }
      expect(code).toBe('ELOOP')
      const repo = repoWithFiles()
      writeFileSync(join(repo, 'notes.txt'), 'UNIQUE-DARWIN-INSIDE\n')
      const s = await snap({ folder: repo, thread: 'main', turn: 'm_1' })
      expect(s.state).toBe('ready')
      expect(allObjects(repo).includes('UNIQUE-VIA-LINKED-PARENT')).toBe(false)
    },
  )
})

describe('#2107 R3: the bridge never writes objects through a link', () => {
  for (const what of ['objects', 'objects/xx'] as const) {
    test(`a linked ${what} folder: the point is not saved and nothing lands outside`, async () => {
      const r3 = realpathSync(mkdtempSync(join(tmpdir(), 'talos-r3-')))
      const repo = join(r3, 'repo')
      const outside = join(r3, 'outside')
      mkdirSync(repo)
      mkdirSync(outside)
      const idEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Alex Example',
        GIT_AUTHOR_EMAIL: 'alex@example.com',
        GIT_COMMITTER_NAME: 'Alex Example',
        GIT_COMMITTER_EMAIL: 'alex@example.com',
      }
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
      writeFileSync(join(repo, 'p.txt'), 'old\n')
      spawnSync('git', ['add', '-A'], { cwd: repo, env: idEnv })
      spawnSync('git', ['commit', '-q', '-m', 'one'], { cwd: repo, env: idEnv })
      writeFileSync(join(repo, 'p.txt'), 'fresh bytes for r3\n')
      const id = spawnSync('git', ['hash-object', '--stdin'], {
        input: 'fresh bytes for r3\n',
        encoding: 'utf8',
      }).stdout.trim()
      if (what === 'objects') {
        const objs = join(repo, '.git', 'objects')
        cpSync(objs, join(outside, 'objects'), { recursive: true })
        rmSync(objs, { recursive: true, force: true })
        symlinkSync(join(outside, 'objects'), objs)
      } else {
        symlinkSync(outside, join(repo, '.git', 'objects', id.slice(0, 2)))
      }
      const before = readdirSync(outside, { recursive: true }).length
      const s = await snapshotFolder({
        folder: repo,
        thread: 't',
        turn: 'r3',
        undoDir: join(r3, 'store'),
        env: { ...process.env, HOME: r3 },
      })
      expect(s).toMatchObject({ state: 'not_saved', kind: 'git' })
      expect(readdirSync(outside, { recursive: true }).length).toBe(before)
      rmSync(r3, { recursive: true, force: true })
    })
  }
})
