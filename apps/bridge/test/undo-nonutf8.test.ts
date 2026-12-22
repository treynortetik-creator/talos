// File names that are not valid UTF-8 (a Latin-1 name from another tool, common on ext4) are bytes all the way: a point saves
// the file under its exact name, a restore puts it back under that name, a name a point left out stays out, and a new file
// of that name is offered for deletion and deleted by its exact bytes (names.ts).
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
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bytesToName, fsPath, hasBadBytes, nameBytes, showName } from '../src/undo/names.ts'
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

const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-bytes-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const d = join(root, `${name}-${n++}`)
  mkdirSync(d, { recursive: true })
  return realpathSync(d)
}
const home = fresh('home')
const gitEnv = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: home,
  GIT_AUTHOR_NAME: 'Alex Example',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Example',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
}
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home }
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

const latin = (s: string) => Buffer.from(s, 'latin1') // 'caf\xe9.txt' is one byte 0xE9, not valid UTF-8
const NAME = latin('caf\xe9.txt')
const NEW = latin('n\xefw.txt')
const at = (d: string, name: Buffer | string) => Buffer.concat([Buffer.from(`${d}/`), Buffer.from(name as never)])
const text = (d: string, name: Buffer) => readFileSync(at(d, name), 'utf8')
const names = (d: string) => readdirSync(d, { encoding: 'buffer' }).map((b) => bytesToName(Buffer.from(b)))

// skip: this file system refuses a name that is not valid UTF-8 (APFS answers EILSEQ), so no such file can be made here
const canMake = (() => {
  const d = fresh('probe')
  try {
    writeFileSync(at(d, NAME), 'x')
    return existsSync(at(d, NAME))
  } catch {
    return false
  }
})()

function repo(files: Array<[Buffer, string]>, untracked: Array<[Buffer, string]> = []): string {
  const d = fresh('repo')
  git(d, 'init', '-q', '-b', 'main')
  for (const [name, body] of files) writeFileSync(at(d, name), body)
  git(d, 'add', '-A')
  git(d, 'commit', '-q', '-m', 'one')
  for (const [name, body] of untracked) writeFileSync(at(d, name), body)
  return d
}

async function point(folder: string) {
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = fresh('store')
  const s = await snapshotFolder({ folder, thread: 'main', turn: 'm_1', undoDir, env })
  points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: 1 })
  const row = points.get('m_1')
  if (row?.state !== 'ready') throw new Error(`no ready point: ${JSON.stringify(s)}`)
  return { row, undoDir }
}

const restore = async (row: Awaited<ReturnType<typeof point>>['row'], undoDir: string, deletes: string[] = []) => {
  const done = await applyRestore(row, { ...trusted(), undoDir, env, deletes })
  if (!done.ok) throw new Error(done.why)
  return done
}

describe('names.ts: a name is kept as its bytes', () => {
  test('any bytes come back exactly, and valid text stays plain text', () => {
    let seed = 7
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed >> 8
    }
    for (let i = 0; i < 300; i++) {
      const b = Buffer.from(Array.from({ length: rnd() % 12 }, () => rnd() % 256))
      expect(nameBytes(bytesToName(b)).equals(b)).toBe(true)
    }
    expect(bytesToName(Buffer.from('café 😀.txt'))).toBe('café 😀.txt')
    expect(hasBadBytes('café 😀.txt')).toBe(false)
    // a real character of the escape range is not mistaken for a byte
    const real = Buffer.from(String.fromCodePoint(0x10ffe9))
    expect(hasBadBytes(bytesToName(real))).toBe(true)
    expect(nameBytes(bytesToName(real)).equals(real)).toBe(true)
    expect(hasBadBytes(bytesToName(NAME))).toBe(true)
    expect(fsPath('plain.txt')).toBe('plain.txt')
    expect(Buffer.isBuffer(fsPath(bytesToName(NAME)))).toBe(true)
    // a name stored as JSON keeps its bytes, and a plain old name is read as it always was
    expect(nameBytes(JSON.parse(JSON.stringify([bytesToName(NAME)]))[0]).equals(NAME)).toBe(true)
  })

  test('shown with \\x escapes for the bad bytes only', () => {
    expect(showName(bytesToName(NAME))).toBe('caf\\xE9.txt')
    expect(showName('café.txt')).toBe('café.txt')
  })
})

// skip: this file system refuses a name that is not valid UTF-8 (APFS answers EILSEQ), so no such file can be made here
describe.skipIf(!canMake)('a git point keeps a name that is not valid UTF-8 as bytes', () => {
  test('a tracked file edited in place by the turn is put back under its exact name', async () => {
    const d = repo([[NAME, 'old\n']])
    const { row, undoDir } = await point(d)
    writeFileSync(at(d, NAME), 'new\n')
    const done = await restore(row, undoDir)
    expect(done.rewritten).toEqual([bytesToName(NAME)])
    expect(text(d, NAME)).toBe('old\n')
    expect(names(d).filter((x) => x !== '.git')).toEqual([bytesToName(NAME)]) // no second file under a lossy name
  })

  test('a tracked file replaced by a write-temp-then-rename is put back', async () => {
    const d = repo([[NAME, 'old\n']])
    const { row, undoDir } = await point(d)
    writeFileSync(join(d, 'tmp.part'), 'new\n')
    renameSync(join(d, 'tmp.part'), at(d, NAME))
    await restore(row, undoDir)
    expect(text(d, NAME)).toBe('old\n')
  })

  test('a tracked file the turn deleted comes back', async () => {
    const d = repo([[NAME, 'old\n']])
    const { row, undoDir } = await point(d)
    rmSync(at(d, NAME))
    const done = await restore(row, undoDir)
    expect(done.recreated).toEqual([bytesToName(NAME)])
    expect(text(d, NAME)).toBe('old\n')
  })

  test('an untracked file the turn made is offered for deletion and, approved, deleted by its bytes', async () => {
    const d = repo([[NAME, 'old\n']])
    const { row, undoDir } = await point(d)
    writeFileSync(at(d, NEW), 'made\n')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra).toEqual([bytesToName(NEW)])
    const done = await restore(row, undoDir, [bytesToName(NEW)])
    expect(done.deleted).toEqual([bytesToName(NEW)])
    expect(done.kept).toEqual([])
    expect(existsSync(at(d, NEW))).toBe(false)
    expect(text(d, NAME)).toBe('old\n')
  })

  test('an untracked file the owner had at the point, changed by the turn, is restored', async () => {
    const d = repo([[latin('a.txt'), 'a\n']], [[NAME, 'then\n']])
    const { row, undoDir } = await point(d)
    writeFileSync(at(d, NAME), 'now\n')
    const done = await restore(row, undoDir)
    expect(done.rewritten).toEqual([bytesToName(NAME)])
    expect(text(d, NAME)).toBe('then\n')
  })

  test('a file with a second name is left out under its exact name, and a restore never writes over it', async () => {
    const d = repo([
      [NAME, 'old\n'],
      [latin('b.txt'), 'b\n'],
    ])
    linkSync(at(d, NAME), join(fresh('elsewhere'), 'twin'))
    const { row, undoDir } = await point(d)
    // stored exactly: the escaped name is plain ASCII in the row, and reads back as the same bytes
    expect(row.linked_json).toContain(bytesToName(NAME))
    expect((JSON.parse(row.linked_json as string) as string[]).map((x) => nameBytes(x).toString('hex'))).toEqual([
      NAME.toString('hex'),
    ])
    writeFileSync(at(d, NAME), 'owner edit\n')
    writeFileSync(join(d, 'b.txt'), 'edited b\n')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.notSaved).toEqual([bytesToName(NAME)])
    const done = await restore(row, undoDir)
    expect(done.rewritten).toEqual(['b.txt'])
    expect(text(d, NAME)).toBe('owner edit\n')
  })

  test('a name that is valid UTF-8 outside ASCII still works as before', async () => {
    const utf8 = Buffer.from('café.txt')
    const d = repo([[utf8, 'old\n']])
    const { row, undoDir } = await point(d)
    writeFileSync(at(d, utf8), 'new\n')
    writeFileSync(join(d, 'nüw.txt'), 'made\n')
    const done = await restore(row, undoDir, ['nüw.txt'])
    expect(done.rewritten).toEqual(['café.txt'])
    expect(done.deleted).toEqual(['nüw.txt'])
    expect(text(d, utf8)).toBe('old\n')
  })
})

// skip: this file system refuses a name that is not valid UTF-8 (APFS answers EILSEQ), so no such file can be made here
describe.skipIf(!canMake)('a copy point keeps a name that is not valid UTF-8 as bytes', () => {
  test('a changed file, one in a folder of such a name, and a new file are put back or deleted by their bytes', async () => {
    const d = fresh('plain')
    const dir = latin('d\xe9r')
    mkdirSync(at(d, dir))
    writeFileSync(at(d, NAME), 'old\n')
    writeFileSync(at(d, Buffer.concat([dir, Buffer.from('/in.txt')])), 'in old\n')
    writeFileSync(join(d, 'plain.txt'), 'p\n')
    const { row, undoDir } = await point(d)
    expect(row.kind).toBe('copy')
    writeFileSync(at(d, NAME), 'new\n')
    writeFileSync(at(d, Buffer.concat([dir, Buffer.from('/in.txt')])), 'in new\n')
    writeFileSync(at(d, NEW), 'made\n')
    const plan = await planRestore(row, { ...trusted(), undoDir, env })
    if (!plan.ok) throw new Error(plan.why)
    expect(plan.extra).toEqual([bytesToName(NEW)])
    const done = await restore(row, undoDir, [bytesToName(NEW)])
    expect(done.deleted).toEqual([bytesToName(NEW)])
    expect(done.failed).toEqual([])
    expect(text(d, NAME)).toBe('old\n')
    expect(readFileSync(at(d, Buffer.concat([dir, Buffer.from('/in.txt')])), 'utf8')).toBe('in old\n')
    expect(existsSync(at(d, NEW))).toBe(false)
    expect(names(d).sort()).toEqual([bytesToName(dir), bytesToName(NAME), 'plain.txt'].sort())
  })

  test('a deleted file comes back, and a file with a second name stays out under its exact name', async () => {
    const d = fresh('plain')
    writeFileSync(at(d, NAME), 'old\n')
    writeFileSync(at(d, NEW), 'twin\n')
    linkSync(at(d, NEW), join(fresh('elsewhere'), 'twin'))
    const { row, undoDir } = await point(d)
    expect((JSON.parse(row.linked_json as string) as string[]).map((x) => nameBytes(x).toString('hex'))).toEqual([
      NEW.toString('hex'),
    ])
    rmSync(at(d, NAME))
    writeFileSync(at(d, NEW), 'owner edit\n')
    const done = await restore(row, undoDir)
    expect(done.recreated).toEqual([bytesToName(NAME)])
    expect(text(d, NAME)).toBe('old\n')
    expect(text(d, NEW)).toBe('owner edit\n')
  })
})
