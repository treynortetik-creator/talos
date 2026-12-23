// UndoService (service.ts): the point is taken before the message is delivered. `before` resolves only once the point is
// recorded, or after the 5 s hold; a point that came too late is thrown away and the row says not_saved; a failure never
// blocks. Points for one thread are taken, recorded and pruned one at a time, so a prune never removes a fresh copy.
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { RestoringRoots } from '../src/undo/busy.ts'
import { UndoPoints } from '../src/undo/points.ts'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { UNDO_HOLD_MS, UndoService } from '../src/undo/service.ts'
import { type Snapshot, type SnapshotOpts, snapshotFolder } from '../src/undo/snapshot.ts'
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
})

describe('fresh copies never leak', () => {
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
})
