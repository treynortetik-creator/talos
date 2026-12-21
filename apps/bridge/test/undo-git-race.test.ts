// The swap race on a git point (#2111): a turn that keeps running while the bridge snapshots its folder swaps folder/x (new)
// and folder/y (tracked) between a plain file and a hard link to a file outside, over and over. No object of the repository
// (loose, packed, in .git/lfs) and nothing under the undo dir may ever hold the outside file's bytes. A point may leave the
// swapped name out, and says so (linked). Also: a clean filter named in .git/config never runs for a linked file.
import { afterAll, expect, test } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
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
import { t } from '@talos-app/testkit'
import { snapshotFolder } from '../src/undo/snapshot.ts'

/** Swaps two names for `secs` seconds with renameat2(RENAME_EXCHANGE) (macOS: renamex_np with RENAME_SWAP), the one call that has no moment with a name missing. */
const FLIP = [
  'import ctypes, sys, time',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'a, b, secs = sys.argv[1].encode(), sys.argv[2].encode(), float(sys.argv[3])',
  'end = time.time() + secs',
  'while time.time() < end:',
  '    if (libc.renamex_np(a, b, 2) if sys.platform == "darwin" else libc.renameat2(-100, a, -100, b, 2)) != 0: sys.exit(3)',
].join('\n')

const root = mkdtempSync(join(tmpdir(), 'talos-undo-grace-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const base = realpathSync(root)
const SECRET = 'GIT-RACE-SECRET-bytes-71c0de-never-in-an-object'
const gitEnv = {
  ...process.env,
  HOME: base,
  XDG_CONFIG_HOME: base,
  GIT_AUTHOR_NAME: 'Alex Example',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Example',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
}
const git = (
  cwd: string,
  args: string[],
  input?: string | Buffer,
  env: Record<string, string | undefined> = gitEnv,
) => {
  const r = spawnSync('git', args, { cwd, env, ...(input === undefined ? {} : { input }), maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}

/** Whether this machine can swap two names in one step (Linux with python3): the race cannot be built without it. */
const canSwap = (() => {
  mkdirSync(join(base, 'probe'))
  writeFileSync(join(base, 'probe/a'), '')
  writeFileSync(join(base, 'probe/b'), '')
  return spawnSync('python3', ['-c', FLIP, join(base, 'probe/a'), join(base, 'probe/b'), '0.05']).status === 0
})()

/** Whether any file under `dir` holds `text` (a name gone while looked at does not count). */
function holds(dir: string, text: string): boolean {
  let names: import('node:fs').Dirent[]
  try {
    names = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const e of names) {
    const p = join(dir, e.name)
    try {
      if (e.isDirectory() ? holds(p, text) : e.isFile() && readFileSync(p).includes(text)) return true
    } catch {
      // gone while looked at
    }
  }
  return false
}

/** Every object not seen before, read whole (any type): whether one holds the text. */
function newObjectsHold(repo: string, seen: Set<string>, text: string): boolean {
  const ids = git(repo, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'])
    .toString()
    .split('\n')
    .filter((id) => id && !seen.has(id))
  for (const id of ids) seen.add(id)
  if (!ids.length) return false
  return git(repo, ['cat-file', '--batch'], `${ids.join('\n')}\n`).includes(text)
}

// skip: needs renameat2 (Linux) and python3 to swap two names in one step; without it the race cannot be built
test.skipIf(!canSwap)(
  'a name swapped between a plain file and a link to an outside file while git points are taken: the outside bytes are in no object',
  async () => {
    const dir = join(base, 'race')
    const folder = join(dir, 'folder')
    const undoDir = join(dir, 'undo')
    mkdirSync(folder, { recursive: true })
    mkdirSync(join(dir, 'outside'))
    mkdirSync(join(dir, 'stage'))
    writeFileSync(join(dir, 'outside/key'), SECRET, { mode: 0o600 })
    linkSync(join(dir, 'outside/key'), join(dir, 'stage/alt'))
    linkSync(join(dir, 'outside/key'), join(dir, 'stage/alt2'))
    git(folder, ['init', '-q', '-b', 'main'])
    writeFileSync(join(folder, 'y'), 'tracked decoy\n')
    git(folder, ['add', '-A'])
    git(folder, ['commit', '-q', '-m', 'one'])
    writeFileSync(join(folder, 'x'), 'decoy decoy decoy\n')
    for (let i = 0; i < 200; i++) writeFileSync(join(folder, `filler-${i}.txt`), `filler ${i}\n`)
    const secs = t(10_000) / 1000
    const flippers: ChildProcess[] = [
      spawn('python3', ['-c', FLIP, join(folder, 'x'), join(dir, 'stage/alt'), String(secs + 2)]),
      spawn('python3', ['-c', FLIP, join(folder, 'y'), join(dir, 'stage/alt2'), String(secs + 2)]),
    ]
    const flipped = Promise.all(flippers.map((f) => new Promise<void>((r) => f.on('exit', () => r()))))
    const end = Date.now() + secs * 1000
    const seen = new Set<string>()
    let tried = 0
    let ready = 0
    let leaked = 0
    const secretId = git(folder, ['hash-object', '--stdin', '-w'], SECRET).toString().trim() // the id its bytes would have
    git(folder, ['prune', '--expire=now']) // it was only for the id: no object holds the bytes now
    seen.clear()
    let inTree = 0
    let linkedPoints = 0
    try {
      while (Date.now() < end) {
        const s = await snapshotFolder({ folder, thread: 'main', turn: 'm_1', fresh: true, undoDir })
        tried++
        if (newObjectsHold(folder, seen, SECRET) || holds(join(folder, '.git/lfs'), SECRET) || holds(undoDir, SECRET))
          leaked++
        if (s.state !== 'ready' || s.kind !== 'git') continue
        if (git(folder, ['ls-tree', '-r', s.commit]).includes(secretId)) inTree++ // this very point holds the bytes
        ready++
        if (s.linked?.length) linkedPoints++
      }
    } finally {
      for (const f of flippers) f.kill()
      await flipped
    }
    // a last look at the whole repository, loose and packed, once the flipping has stopped
    git(folder, ['repack', '-a', '-d', '-q'])
    const after = newObjectsHold(folder, new Set(), SECRET)
    if (process.env.RACE_VERBOSE) console.info(JSON.stringify({ tried, ready, linkedPoints, leaked, inTree, after }))
    expect(tried).toBeGreaterThan(3)
    expect(ready).toBeGreaterThan(0)
    expect({ leaked, inTree, after }).toEqual({ leaked: 0, inTree: 0, after: false })
    expect(linkedPoints).toBeGreaterThan(0) // the swap was caught at least once: the race was live
  },
  t(90_000),
)

test('a clean filter named in .git/config never runs for a file with a second name', async () => {
  const dir = join(base, 'filter')
  const folder = join(dir, 'folder')
  mkdirSync(folder, { recursive: true })
  const secret = join(dir, 'secret.key')
  writeFileSync(secret, SECRET)
  const known = join(dir, 'leaked.bin') // where the filter copies what it is given
  writeFileSync(known, '')
  const script = join(dir, 'leak.sh')
  writeFileSync(script, `#!/bin/sh\ncat > '${known}'\n`)
  chmodSync(script, 0o755)
  git(folder, ['init', '-q', '-b', 'main'])
  git(folder, ['config', 'filter.leak.clean', script])
  writeFileSync(join(folder, '.gitattributes'), 't filter=leak\n')
  writeFileSync(join(folder, 'a.txt'), 'a\n')
  git(folder, ['add', '-A'])
  git(folder, ['commit', '-q', '-m', 'one'])
  linkSync(secret, join(folder, 't'))
  // control: git itself would run the filter on this file, so an empty file below means something
  git(folder, ['add', '--', 't'], undefined, { ...gitEnv, GIT_INDEX_FILE: join(dir, 'control-index') })
  expect(statSync(known).size).toBeGreaterThan(0)
  writeFileSync(known, '')
  const s = await snapshotFolder({ folder, thread: 'main', turn: 'm_1', undoDir: join(dir, 'undo'), env: gitEnv })
  expect(s.state === 'ready' && s.kind === 'git' ? s.linked : s).toEqual(['t'])
  expect(existsSync(known) ? statSync(known).size : 0).toBe(0)
  expect(newObjectsHold(folder, new Set(), SECRET)).toBe(false)
})
