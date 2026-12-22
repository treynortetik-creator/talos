// UndoService (service.ts): the point is taken before the message is delivered. `before` resolves only once the point is
// recorded, or after the 5 s hold; a point that came too late is thrown away and the row says not_saved; a failure never
// blocks. Points for one thread are taken, recorded and pruned one at a time, so a prune never removes a fresh copy.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { processStartTime } from '../src/proc-identity.ts'
import { RestoringRoots } from '../src/undo/busy.ts'
import { sweepFreshCopies, UndoPoints } from '../src/undo/points.ts'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { UNDO_HOLD_MS, UndoService } from '../src/undo/service.ts'
import { type Snapshot, type SnapshotOpts, snapshotFolder } from '../src/undo/snapshot.ts'
import { StoreLock } from '../src/undo/store-lock.ts'
import { undoOn } from './undo-on.ts'

undoOn()

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

const root = mkdtempSync(join(tmpdir(), 'talos-undo-service-'))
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
  return { code: r.status, out: r.stdout.trim() }
}
const repo = () => {
  const r = fresh('repo')
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  return r
}
const plain = () => {
  const d = fresh('plain')
  writeFileSync(join(d, 'a.txt'), 'a\n')
  return d
}
/** A snapshot the test lets finish: the real one runs, its result waits for `release`. */
function gated() {
  const gates: Array<() => void> = []
  const started: string[] = []
  const snapshot = async (o: SnapshotOpts): Promise<Snapshot> => {
    started.push(o.turn)
    const s = await snapshotFolder(o)
    await new Promise<void>((res) => gates.push(res))
    return s
  }
  return { snapshot, started, release: () => gates.shift()?.(), waiting: () => gates.length }
}
// generous on purpose: real git runs under a loaded machine (CI beside it); this waits for a condition, it times nothing
const settle = async (until: () => boolean) => {
  for (let i = 0; i < 7500 && !until(); i++) await Bun.sleep(2)
  if (!until()) throw new Error('condition never held')
}
function service(o: { snapshot?: UndoService['deps']['snapshot']; keep?: { git: number; copy: number } } = {}) {
  const clock = fakeClock()
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = fresh('store')
  const recorded: string[][] = []
  const svc = new UndoService({
    points,
    undoDir,
    clock,
    log: nullLogger,
    env,
    ...(o.snapshot ? { snapshot: o.snapshot } : {}),
    ...(o.keep ? { keep: o.keep } : {}),
    changed: (ids) => recorded.push([...ids]),
  })
  return { svc, points, clock, undoDir, recorded }
}

describe('UndoService.before', () => {
  setDefaultTimeout(30_000)
  test('the hold is 5 seconds', () => {
    expect(UNDO_HOLD_MS).toBe(5000)
  })

  test('resolves only once the point is recorded', async () => {
    const g = gated()
    const { svc, points } = service({ snapshot: g.snapshot })
    const r = repo()
    let done = false
    const p = svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: r }).then(() => {
      done = true
    })
    await settle(() => g.waiting() === 1)
    expect(done).toBe(false)
    expect(points.get('m_1')).toBeUndefined()
    g.release()
    await p
    expect(points.get('m_1')).toMatchObject({ state: 'ready', kind: 'git', root: realpathSync(r) })
  })

  test('after the hold it resolves anyway; the late point is thrown away and the row says not_saved', async () => {
    const g = gated()
    const { svc, points, clock } = service({ snapshot: g.snapshot })
    const r = repo()
    const p = svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: r })
    await settle(() => g.waiting() === 1)
    clock.advance(UNDO_HOLD_MS)
    await p // delivery goes ahead
    g.release()
    await settle(() => points.get('m_1') !== undefined)
    expect(points.get('m_1')?.state).toBe('not_saved')
    await settle(() => git(r, 'rev-parse', '-q', '--verify', 'refs/talos/undo/main/m_1').code !== 0)
  })

  test('a snapshot that throws never blocks: not_saved', async () => {
    const { svc, points } = service({
      snapshot: async () => {
        throw new Error('boom')
      },
    })
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: repo() })
    expect(points.get('m_1')?.state).toBe('not_saved')
  })

  test('no folder known: not_saved, and nothing runs', async () => {
    let ran = false
    const { svc, points } = service({
      snapshot: async (o) => {
        ran = true
        return snapshotFolder(o)
      },
    })
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: undefined })
    await settle(() => points.get('m_1') !== undefined)
    expect(points.get('m_1')?.state).toBe('not_saved')
    expect(ran).toBe(false)
  })

  test('several messages in one turn share one point', async () => {
    const { svc, points } = service()
    const r = repo()
    await svc.before({
      messages: [
        { id: 'm_1', thread: 'main' },
        { id: 'm_2', thread: 'trip' },
      ],
      folder: r,
    })
    expect(points.get('m_1')).toMatchObject({ state: 'ready', ref: 'refs/talos/undo/trip/m_2' })
    expect(points.get('m_2')).toMatchObject({ state: 'ready', ref: 'refs/talos/undo/trip/m_2' })
  })

  test('replace: the point taken for where the turn really ran wins over an earlier one', async () => {
    const { svc, points } = service()
    const worker = repo()
    const main = repo()
    await svc.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: worker })
    await svc.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: main, replace: true })
    expect(points.get('m_1')).toMatchObject({ state: 'ready', root: realpathSync(main) })
    // the worker folder's point is not left behind (released right after the record)
    await settle(() => git(worker, 'rev-parse', '-q', '--verify', 'refs/talos/undo/trip/m_1').code !== 0)
  })

  test('replace with a point that failed still marks the row not_saved (it is not the folder the turn ran in)', async () => {
    const calls: string[] = []
    const { svc, points } = service({
      snapshot: async (o) => {
        calls.push(o.folder)
        return calls.length === 1 ? snapshotFolder(o) : { state: 'not_saved', kind: 'git', root: o.folder, why: 'x' }
      },
    })
    await svc.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: repo() })
    await svc.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: repo(), replace: true })
    expect(points.get('m_1')?.state).toBe('not_saved')
  })

  test('record and prune for one thread never overlap: a queued point waits, and the fresh copy survives', async () => {
    const g = gated()
    const { svc, points } = service({ snapshot: g.snapshot, keep: { git: 50, copy: 1 } })
    const folder = plain()
    const p1 = svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder })
    await settle(() => g.waiting() === 1)
    const p2 = svc.before({ messages: [{ id: 'm_2', thread: 'main' }], folder })
    await Bun.sleep(20)
    expect(g.started).toEqual(['m_1']) // the second waits for the first's record and prune
    g.release()
    await p1
    await settle(() => g.waiting() === 1)
    g.release()
    await p2
    await settle(() => points.get('m_1') === undefined) // m_2's own prune, after its record
    const r2 = points.get('m_2')
    expect(r2?.state).toBe('ready')
    expect(existsSync(r2?.path ?? '')).toBe(true)
  })

  test('no folder known: resolves at once, even while the thread has a point in progress', async () => {
    const g = gated()
    const { svc, points } = service({ snapshot: g.snapshot })
    void svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: repo() })
    await settle(() => g.waiting() === 1)
    let done = false
    void svc.before({ messages: [{ id: 'm_2', thread: 'main' }], folder: undefined }).then(() => {
      done = true
    })
    await settle(() => done)
    g.release()
    await settle(() => points.get('m_2')?.state === 'not_saved')
  })

  test('delivery waits for the record, not for retention', async () => {
    let releasePrune = () => {}
    class SlowPrune extends UndoPoints {
      override prune() {
        return new Promise<number>((res) => {
          releasePrune = () => res(0)
        })
      }
    }
    const points = new SlowPrune(new Database(':memory:'))
    const svc = new UndoService({ points, undoDir: fresh('store'), clock: fakeClock(), log: nullLogger, env })
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: repo() }) // returns with the prune still running
    expect(points.get('m_1')?.state).toBe('ready')
    releasePrune()
  })

  test('a message that already has a point is not snapshotted again (a replay after its turn may have run)', async () => {
    let calls = 0
    const { svc, points } = service({
      snapshot: async (o) => {
        calls++
        return snapshotFolder(o)
      },
    })
    const r = repo()
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: r })
    const first = points.get('m_1')?.commit_id
    writeFileSync(join(r, 'a.txt'), 'changed by the turn\n')
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: r })
    expect(calls).toBe(1)
    expect(points.get('m_1')?.commit_id).toBe(first as string)
  })

  test('a turn where only some messages already have a point: the others say not_saved', async () => {
    let calls = 0
    const { svc, points } = service({
      snapshot: async (o) => {
        calls++
        return snapshotFolder(o)
      },
    })
    const r = repo()
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: r })
    await svc.before({
      messages: [
        { id: 'm_1', thread: 'main' },
        { id: 'm_2', thread: 'main' },
      ],
      folder: r,
    })
    await settle(() => points.get('m_2') !== undefined)
    expect(calls).toBe(1)
    expect(points.get('m_1')?.state).toBe('ready')
    expect(points.get('m_2')?.state).toBe('not_saved')
  })

  test('elsewhere: a new point only when the earlier one was of another folder', async () => {
    const { svc, points } = service()
    const worker = repo()
    const main = repo()
    await svc.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: main })
    const first = points.get('m_1')?.commit_id
    writeFileSync(join(main, 'a.txt'), 'changed by the turn\n')
    await svc.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: main, replace: 'elsewhere' })
    expect(points.get('m_1')?.commit_id).toBe(first as string) // same folder: kept
    await svc.before({ messages: [{ id: 'm_2', thread: 'trip' }], folder: worker })
    await svc.before({ messages: [{ id: 'm_2', thread: 'trip' }], folder: main, replace: 'elsewhere' })
    expect(points.get('m_2')).toMatchObject({ state: 'ready', root: realpathSync(main) })
  })

  test('elsewhere: a subfolder in the same Git working tree keeps the original point', async () => {
    const { svc, points } = service()
    const outer = repo()
    const inner = join(outer, 'sub')
    mkdirSync(inner)
    const messages = [{ id: 'm_1', thread: 'general' }]
    await svc.before({ messages, folder: outer })
    const first = points.get('m_1')?.commit_id
    writeFileSync(join(inner, 'notes.txt'), 'during')
    await svc.before({ messages, folder: inner, replace: 'elsewhere' })
    expect(points.get('m_1')).toMatchObject({ state: 'ready', kind: 'git', commit_id: first })
  })

  test('elsewhere: a nested repository gets its own Git point', async () => {
    const { svc, points } = service()
    const outer = repo()
    const inner = join(outer, 'nested')
    mkdirSync(inner)
    const messages = [{ id: 'm_1', thread: 'general' }]
    await svc.before({ messages, folder: outer })
    git(inner, 'init', '-q', '-b', 'main')
    await svc.before({ messages, folder: inner, replace: 'elsewhere' })
    expect(points.get('m_1')).toMatchObject({ state: 'ready', kind: 'git', root: realpathSync(inner) })
  })

  test('elsewhere: a folder that became a repository replaces its copy with a Git point', async () => {
    const { svc, points } = service()
    const folder = plain()
    const messages = [{ id: 'm_1', thread: 'general' }]
    await svc.before({ messages, folder })
    expect(points.get('m_1')?.kind).toBe('copy')
    git(folder, 'init', '-q', '-b', 'main')
    await svc.before({ messages, folder, replace: 'elsewhere' })
    expect(points.get('m_1')).toMatchObject({ state: 'ready', kind: 'git', root: realpathSync(folder) })
  })

  test('elsewhere: an earlier point recorded under a linked path counts as the same folder', async () => {
    let calls = 0
    const { svc, points } = service({
      snapshot: async (o) => {
        calls++
        return snapshotFolder(o)
      },
    })
    const main = repo()
    const link = join(fresh('links'), 'main-link')
    symlinkSync(main, link)
    points.record({
      message_id: 'm_1',
      thread_id: 'main',
      turn: 'm_1',
      snapshot: { state: 'not_saved', kind: 'git', root: link, why: 'stopped' },
      at: 1,
    })
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: link, replace: 'elsewhere' })
    expect(calls).toBe(0)
  })

  test("a point's time is taken after its snapshot: a file born during the snapshot is not taken for new", async () => {
    const { svc, points, clock } = service({
      snapshot: async (o) => {
        const s = await snapshotFolder(o)
        clock.advance(1000) // the snapshot took a while
        return s
      },
    })
    const before = clock.now()
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: repo() })
    expect(points.get('m_1')?.created_at).toBe(before + 1000)
  })

  test('other threads do not wait for each other', async () => {
    const g = gated()
    const { svc } = service({ snapshot: g.snapshot })
    void svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: repo() })
    void svc.before({ messages: [{ id: 'm_2', thread: 'trip' }], folder: repo() })
    await settle(() => g.started.length === 2)
    g.release()
    g.release()
  })
})

describe('RestoringRoots', () => {
  test('two restores whose folders overlap never run at once', async () => {
    const roots = new RestoringRoots()
    const order: string[] = []
    let open = () => {}
    const gate = new Promise<void>((r) => {
      open = r
    })
    const outer = roots.hold('/w/repo', async () => {
      order.push('repo start')
      await gate
      order.push('repo end')
    })
    const inner = roots.hold('/w/repo/sub', async () => {
      order.push('sub')
    })
    await Bun.sleep(20)
    open()
    await Promise.all([outer, inner])
    expect(order).toEqual(['repo start', 'repo end', 'sub'])
  })
})

describe('UndoService tells the app of each point it records (marks.ts)', () => {
  test('a point taken, and the not_saved rows of a turn whose other message was handed over before', async () => {
    const { svc, recorded } = service()
    const r = repo()
    await svc.before({ messages: [{ id: 'm_1', thread: 'main' }], folder: r })
    await settle(() => recorded.length === 1)
    expect(recorded).toEqual([['m_1']])
    // m_1 has a row (handed over before): only m_2 gets one now, as not_saved, and the app is told of it
    await svc.before({
      messages: [
        { id: 'm_1', thread: 'main' },
        { id: 'm_2', thread: 'main' },
      ],
      folder: undefined,
    })
    await settle(() => recorded.length === 2)
    expect(recorded[1]).toEqual(['m_2'])
  })
})

test('a reroute into an ignored subfolder restores the folder that ran the turn', async () => {
  const { readFileSync } = await import('node:fs')
  const { applyRestore } = await import('../src/undo/restore.ts')
  const { svc, points, undoDir } = service()
  const outer = repo()
  writeFileSync(join(outer, '.gitignore'), 'scratch/\n')
  const inner = join(outer, 'scratch')
  mkdirSync(inner)
  const note = join(inner, 'notes.txt')
  writeFileSync(note, 'before')
  const messages = [{ id: 'm_1', thread: 'general' }]
  await svc.before({ messages, folder: outer })
  await svc.before({ messages, folder: inner, replace: 'elsewhere' })
  await svc.exclusive(['general'], async () => {})
  writeFileSync(note, 'during')
  const row = points.get('m_1')
  if (!row) throw new Error('missing point')
  const done = await applyRestore(row, { undoDir, deletes: [] })
  expect(done.ok).toBe(true)
  expect(readFileSync(note, 'utf8')).toBe('before')
})

describe('a reroute leaves the other messages sharing a copy alone', () => {
  const setup = async () => {
    const s = service()
    const first = plain()
    const second = plain()
    writeFileSync(join(first, 'a.txt'), 'first folder before turn')
    writeFileSync(join(second, 'a.txt'), 'second folder before turn')
    const a = { id: 'm_1', thread: 'general' }
    const b = { id: 'm_2', thread: 'trip' }
    await s.svc.before({ messages: [a, b], folder: first })
    await s.svc.before({ messages: [b], folder: second, replace: 'elsewhere' })
    await s.svc.exclusive(['trip', 'general'], async () => {})
    return { ...s, first, second, a, b }
  }

  test('rerouting one backlog message preserves the other saved copy', async () => {
    const { applyRestore } = await import('../src/undo/restore.ts')
    const { readFileSync } = await import('node:fs')
    const { points, undoDir, first, second, a, b } = await setup()
    writeFileSync(join(first, 'a.txt'), 'turn edit')
    writeFileSync(join(second, 'a.txt'), 'turn edit')
    const rowA = points.get(a.id)
    const rowB = points.get(b.id)
    if (rowA?.state !== 'ready' || rowB?.state !== 'ready') throw new Error('expected retained points')
    expect(rowA.path).not.toBe(rowB.path)
    expect((await applyRestore(rowA, { undoDir, deletes: [] })).ok).toBe(true)
    expect(readFileSync(join(first, 'a.txt'), 'utf8')).toBe('first folder before turn')
    expect((await applyRestore(rowB, { undoDir, deletes: [] })).ok).toBe(true)
    expect(readFileSync(join(second, 'a.txt'), 'utf8')).toBe('second folder before turn')
  })

  test('retention frees a copy only when no message names it, and its own folder goes too', async () => {
    const { points, undoDir, a, b } = await setup()
    const pathA = points.get(a.id)?.path as string
    const pathB = points.get(b.id)?.path as string
    expect(existsSync(pathA)).toBe(true)
    expect(existsSync(pathB)).toBe(true)
    const prune = (thread: string) => points.prune(thread, { undoDir, env, keep: { git: 0, copy: 0 } })
    expect(await prune('general')).toBe(1)
    expect(existsSync(pathA)).toBe(false)
    expect(existsSync(pathB)).toBe(true)
    expect(await prune('trip')).toBe(1)
    expect(existsSync(pathB)).toBe(false)
    expect(existsSync(join(pathB, '..'))).toBe(false)
  })

  test('a copy two messages still name survives the reroute of both only until neither names it', async () => {
    const { svc, points, first, second, a, b } = await setup()
    const old = points.get(a.id)?.path as string
    expect(existsSync(old)).toBe(true) // b moved away; a still names it
    await svc.before({ messages: [a, b], folder: second, replace: 'elsewhere' })
    await svc.exclusive(['trip', 'general'], async () => {})
    expect(existsSync(old)).toBe(false) // nothing names it now
    expect(points.get(a.id)?.path).toBe(points.get(b.id)?.path)
    expect(first).not.toBe(second)
  })
})

describe('a reroute of a git point leaves the other messages sharing it alone', () => {
  const rerouted = async () => {
    const s = service()
    const x = repo()
    const y = repo()
    writeFileSync(join(x, 'a.txt'), 'x before turn')
    const c = { id: 'm_1', thread: 'general' }
    const a = { id: 'm_2', thread: 'general' }
    const b = { id: 'm_3', thread: 'trip' }
    await s.svc.before({ messages: [c, a, b], folder: x })
    const shared = s.points.get(a.id)
    await s.svc.before({ messages: [b], folder: y, replace: 'elsewhere' })
    return { ...s, x, y, a, b, c, shared }
  }

  test('rerouting b into a second repo keeps a restorable from its own point', async () => {
    const { applyRestore } = await import('../src/undo/restore.ts')
    const { readFileSync } = await import('node:fs')
    const { svc, points, undoDir, x, a } = await rerouted()
    await svc.exclusive(['trip', 'general'], async () => {})
    const row = points.get(a.id)
    if (row?.state !== 'ready' || !row.ref) throw new Error('expected a git point')
    expect(git(x, 'rev-parse', '-q', '--verify', row.ref).out).toBe(row.commit_id as string)
    writeFileSync(join(x, 'a.txt'), 'turn edit')
    expect((await applyRestore(row, { undoDir, deletes: [] })).ok).toBe(true)
    expect(readFileSync(join(x, 'a.txt'), 'utf8')).toBe('x before turn')
  })

  test('rerouting b away and back never moves the ref a and c still name', async () => {
    const { svc, points, x, a, b, c, shared } = await rerouted()
    await svc.before({ messages: [b], folder: x, replace: 'elsewhere' })
    await svc.exclusive(['trip', 'general'], async () => {})
    for (const id of [a.id, c.id]) {
      const row = points.get(id)
      expect(row?.ref).toBe(shared?.ref as string)
      expect(row?.commit_id).toBe(shared?.commit_id as string)
    }
    expect(points.get(b.id)?.ref).not.toBe(shared?.ref as string)
    expect(git(x, 'rev-parse', '-q', '--verify', shared?.ref as string).out).toBe(shared?.commit_id as string)
    git(x, 'gc', '-q', '--prune=now')
    expect(git(x, 'cat-file', '-e', shared?.commit_id as string).code).toBe(0)
  })

  test('retention deletes exactly the ref a pruned fresh point holds', async () => {
    const { svc, points, undoDir, x, a, b, shared } = await rerouted()
    await svc.before({ messages: [b], folder: x, replace: 'elsewhere' })
    await svc.exclusive(['trip', 'general'], async () => {})
    const fresh = points.get(b.id)?.ref as string
    await points.prune('trip', { undoDir, env, keep: { git: 0, copy: 0 } })
    expect(git(x, 'rev-parse', '-q', '--verify', fresh).code).not.toBe(0)
    expect(git(x, 'rev-parse', '-q', '--verify', shared?.ref as string).code).toBe(0)
    expect(points.get(a.id)).toBeDefined()
  })
})

describe('fresh copies never leak', () => {
  const freshDirs = (undoDir: string) => readdirSync(undoDir).filter((n) => n.includes('.r-'))

  test('a bridge that stops while a rerouted point is being taken releases the fresh copy', async () => {
    const g = gated()
    const { svc, points, undoDir } = service({ snapshot: g.snapshot })
    const done = svc.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: plain(), replace: true })
    await settle(() => g.waiting() === 1)
    expect(freshDirs(undoDir).length).toBe(1) // the copy is made, its row is not
    svc.abandon()
    g.release()
    await done
    await svc.exclusive(['trip'], async () => {})
    expect(freshDirs(undoDir)).toEqual([])
    expect(points.get('m_1')).toBeUndefined()
  })

  test('the start-up sweep removes an unnamed fresh copy, keeps a named one, and leaves normal folders alone', async () => {
    const points = new UndoPoints(new Database(':memory:'))
    const undoDir = fresh('store')
    const put = (dir: string, turn: string) => {
      mkdirSync(join(undoDir, dir, turn), { recursive: true })
      writeFileSync(join(undoDir, dir, turn, 'a.txt'), 'x')
      return join(undoDir, dir, turn)
    }
    const unnamed = put('trip.r-abcd1234', 'm_9')
    const named = put('trip.r-abcd1235', 'm_8')
    const normal = put('trip', 'm_7')
    const lookalike = put('trip.r-nothex', 'm_6')
    points.record({
      message_id: 'm_8',
      thread_id: 'trip',
      turn: 'm_8',
      snapshot: { state: 'ready', kind: 'copy', root: plain(), path: named },
      at: 1,
    })
    const svc = new UndoService({ points, undoDir, clock: fakeClock(), log: nullLogger, env })
    await svc.ready()
    expect(existsSync(unnamed)).toBe(false)
    expect(existsSync(join(undoDir, 'trip.r-abcd1234'))).toBe(false) // its empty folder goes too
    expect(existsSync(named)).toBe(true)
    expect(existsSync(normal)).toBe(true)
    expect(existsSync(lookalike)).toBe(true)
  })

  test('a fresh copy that fails leaves no empty folder of its own', async () => {
    const undoDir = fresh('store')
    const afterCopy = () => {
      throw new Error('no space')
    }
    const s = await snapshotFolder({
      folder: plain(),
      thread: 'trip',
      turn: 'm_1',
      undoDir,
      env,
      fresh: true,
      afterCopy,
    })
    expect(s.state).toBe('not_saved')
    expect(freshDirs(undoDir)).toEqual([])
  })
})

describe('the start-up sweep compares paths with links resolved', () => {
  /** A copy a row names by one spelling of the store; the service then starts on another. */
  const sweepWith = async (rowSpelling: 'link' | 'real', startSpelling: 'link' | 'real') => {
    const real = fresh('realhome')
    const link = join(fresh('links'), 'home')
    symlinkSync(real, link)
    const spell = { real, link }
    mkdirSync(join(real, 'store', 'trip.r-abcd1234', 'm_8'), { recursive: true })
    writeFileSync(join(real, 'store', 'trip.r-abcd1234', 'm_8', 'a.txt'), 'x')
    const points = new UndoPoints(new Database(':memory:'))
    points.record({
      message_id: 'm_8',
      thread_id: 'trip',
      turn: 'm_8',
      snapshot: {
        state: 'ready',
        kind: 'copy',
        root: plain(),
        path: join(spell[rowSpelling], 'store', 'trip.r-abcd1234', 'm_8'),
      },
      at: 1,
    })
    const svc = new UndoService({
      points,
      undoDir: join(spell[startSpelling], 'store'),
      clock: fakeClock(),
      log: nullLogger,
      env,
    })
    await svc.ready()
    return join(real, 'store', 'trip.r-abcd1234', 'm_8')
  }

  test('a row written under a linked spelling still names its copy after a start by the real path', async () => {
    expect(existsSync(await sweepWith('link', 'real'))).toBe(true)
  })

  test('a row written by the real path still names its copy after a start through the link', async () => {
    expect(existsSync(await sweepWith('real', 'link'))).toBe(true)
  })

  test('a second live bridge mid-take keeps its fresh copy from the other bridge sweep, and the skip is logged', async () => {
    const undoDir = fresh('store')
    const g = gated()
    const mk = (extra: Partial<ConstructorParameters<typeof UndoService>[0]> = {}) =>
      new UndoService({
        points: new UndoPoints(new Database(':memory:')),
        undoDir,
        clock: fakeClock(),
        log: nullLogger,
        env,
        ...extra,
      })
    const a = mk({ snapshot: g.snapshot })
    await a.ready()
    const done = a.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: plain(), replace: true })
    await settle(() => g.waiting() === 1) // the copy is made, its row is not, and a holds the lock
    const copy = readdirSync(undoDir).find((n) => n.includes('.r-')) as string
    expect(copy).toBeDefined()
    const said: string[] = []
    const b = mk({ log: { ...nullLogger, info: (m: string) => void said.push(m) } })
    await b.ready()
    expect(existsSync(join(undoDir, copy, 'm_1'))).toBe(true)
    expect(said.some((m) => m.includes('sweep skipped'))).toBe(true)
    g.release()
    await done
    await a.exclusive(['trip'], async () => {})
    expect(existsSync(join(undoDir, '.undo.lock'))).toBe(false) // the last hold gives it back
  })

  test('a lock left by a process that is gone does not stop the sweep', async () => {
    const undoDir = fresh('store')
    const dead = join(undoDir, 'trip.r-abcd1234', 'm_3')
    mkdirSync(dead, { recursive: true })
    writeFileSync(
      join(undoDir, '.undo.lock'),
      JSON.stringify({ pid: 2_147_483_000, start: 'linux:000000000000:1', token: 'x' }),
    )
    const svc = new UndoService({
      points: new UndoPoints(new Database(':memory:')),
      undoDir,
      clock: fakeClock(),
      log: nullLogger,
      env,
    })
    await svc.ready()
    expect(existsSync(dead)).toBe(false)
  })

  test('a reroute that starts while another bridge sweeps waits for the lock, and its copy survives that sweep', async () => {
    const undoDir = fresh('store')
    const points = new UndoPoints(new Database(':memory:'))
    const a = new UndoService({ points, undoDir, clock: fakeClock(), log: nullLogger, env })
    await a.ready()
    const sweeper = new StoreLock(undoDir) // bridge B, inside its sweep
    expect(sweeper.tryHold()).toBe(true)
    const done = a.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: plain(), replace: true })
    await Bun.sleep(150) // timing-ok: a bounded look at A waiting; the copy must not exist while B holds the lock
    expect(readdirSync(undoDir).filter((n) => n.includes('.r-'))).toEqual([])
    await sweepFreshCopies(new UndoPoints(new Database(':memory:')), undoDir) // B's sweep, with no row for A's copy
    sweeper.release()
    await done
    await a.exclusive(['trip'], async () => {})
    const row = points.get('m_1')
    if (row?.state !== 'ready') throw new Error('expected a ready point')
    expect(existsSync(row.path as string)).toBe(true)
  })

  test('a reroute that never gets the lock makes no fresh copy and leaves the row not_saved', async () => {
    const undoDir = fresh('store')
    const points = new UndoPoints(new Database(':memory:'))
    const a = new UndoService({
      points,
      undoDir,
      clock: fakeClock(),
      log: nullLogger,
      env,
      lockWait: { tries: 3, gapMs: 5 },
    })
    await a.ready()
    const sweeper = new StoreLock(undoDir)
    expect(sweeper.tryHold()).toBe(true)
    await a.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: plain(), replace: true })
    await a.exclusive(['trip'], async () => {})
    sweeper.release()
    expect(points.get('m_1')?.state).toBe('not_saved')
    expect(readdirSync(undoDir).filter((n) => n.includes('.r-'))).toEqual([])
  })

  const reroute = async (lockFile: (undoDir: string) => void) => {
    const undoDir = fresh('store')
    lockFile(join(undoDir, '.undo.lock'))
    const points = new UndoPoints(new Database(':memory:'))
    // no wait at all: a take that got through did it by taking the lock over, on its first look
    const a = new UndoService({
      points,
      undoDir,
      clock: fakeClock(),
      log: nullLogger,
      env,
      lockWait: { tries: 0, gapMs: 0 },
    })
    await a.ready()
    await a.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: plain(), replace: true })
    await a.exclusive(['trip'], async () => {})
    return points.get('m_1')?.state
  }
  const longAgo = new Date(Date.now() - 600_000)

  test('a live holder whose start token cannot be read is held, not stale: the reroute waits out and the sweep skips', async () => {
    const holder = Bun.spawn(['sleep', '60'])
    try {
      const undoDir = fresh('store')
      mkdirSync(undoDir, { recursive: true })
      writeFileSync(
        join(undoDir, '.undo.lock'),
        JSON.stringify({ pid: holder.pid, start: 'linux:000000000000:1', token: 'x' }),
      )
      const startOf = (p: number) => (p === holder.pid ? null : processStartTime(p))
      const lines: string[] = []
      const log = { ...nullLogger, info: (m: string) => void lines.push(m) }
      const points = new UndoPoints(new Database(':memory:'))
      const a = new UndoService({
        points,
        undoDir,
        clock: fakeClock(),
        log,
        env,
        startOf,
        lockWait: { tries: 3, gapMs: 5 },
      })
      await a.ready()
      expect(lines.some((l) => l.includes('sweep skipped'))).toBe(true)
      await a.before({ messages: [{ id: 'm_1', thread: 'trip' }], folder: plain(), replace: true })
      await a.exclusive(['trip'], async () => {})
      expect(points.get('m_1')?.state).toBe('not_saved')
      expect(readdirSync(undoDir).filter((n) => n.includes('.r-'))).toEqual([])
      expect(JSON.parse(readFileSync(join(undoDir, '.undo.lock'), 'utf8')).token).toBe('x')
    } finally {
      holder.kill()
      await holder.exited
    }
  })

  test('a reroute takes over a lock left by a dead process at once and makes its fresh copy', async () => {
    const state = await reroute((f) =>
      writeFileSync(f, JSON.stringify({ pid: 2_147_483_000, start: 'linux:000000000000:1', token: 'x' })),
    )
    expect(state).toBe('ready')
  })

  test('a reroute takes over an empty or corrupt lock file once it is older than the write grace', async () => {
    for (const body of ['', '{"pid":']) {
      const state = await reroute((f) => {
        writeFileSync(f, body)
        utimesSync(f, longAgo, longAgo)
      })
      expect(state).toBe('ready')
    }
  })

  test('a lock file that is empty but new is a holder mid-write: no fresh copy', async () => {
    expect(await reroute((f) => writeFileSync(f, ''))).toBe('not_saved')
  })
})
