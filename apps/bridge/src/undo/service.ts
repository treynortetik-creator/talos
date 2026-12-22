// Takes the undo point for a turn before its message is delivered (the router and the backlog call `before`, then
// deliver). Delivery waits until the point is recorded, but never longer than UNDO_HOLD_MS: then it goes ahead, the
// snapshot is stopped, and a point that still came is thrown away (it may already hold the turn's own edits), so the row
// says not_saved. Nothing here ever throws into delivery.
//
// Points for one thread are taken, recorded and pruned one at a time (KeyedChain): a copy's folder is named by thread
// and turn only, so a prune running beside a record could remove a fresh copy (points.ts).
import { UNDO } from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import { KeyedChain } from '../keyed-chain.ts'
import type { Logger } from '../log.ts'
import { runCommandAsync } from '../run-command.ts'
import {
  type PointLocation,
  releasePoint,
  sweepFreshCopies,
  type UNDO_RETENTION,
  type UndoPointRow,
  type UndoPoints,
} from './points.ts'
import {
  cleanEnv,
  realpathOrAncestor,
  type Snapshot,
  type SnapshotOpts,
  snapshotFolder,
  snapshotGitRoot,
} from './snapshot.ts'
import { StoreLock } from './store-lock.ts'

export const UNDO_HOLD_MS = 5000
const RELEASE_TIMEOUT_MS = 10_000

export type UndoDeps = {
  points: UndoPoints
  /** `paths(home).undo` */
  undoDir: string
  clock: Clock
  log: Logger
  env?: Record<string, string | undefined>
  snapshot?: (o: SnapshotOpts) => Promise<Snapshot>
  keep?: typeof UNDO_RETENTION
  /** How long a take that needs a fresh copy waits for the store lock (default 100 looks, 25 ms apart). */
  lockWait?: { tries: number; gapMs: number }
  /** The start token of a pid, for the store lock (default: the real one); a test stubs it. */
  startOf?: (pid: number) => string | null
  /** Notify the app when a point arrives late, changes or is pruned. */
  changed?: (messageIds: readonly string[]) => void
}

/** One turn: the owner messages it answers (the last one names the point) and the folder it runs in. */
export type UndoTurn = {
  messages: ReadonlyArray<{ id: string; thread: string }>
  /** Undefined when the folder is not known: the rows say not_saved. */
  folder: string | undefined
  /**
   * The turn moved to another folder (main took it after the worker's point was taken): this point wins. 'elsewhere':
   * only when the point already recorded is of another folder (a route seen twice; main may have run it before).
   */
  replace?: boolean | 'elsewhere'
}

export class UndoService {
  private readonly chain = new KeyedChain()
  /** Holds that are still waiting: `abandon` ends each of them. */
  private readonly holds = new Set<() => void>()
  private abandoned = false

  /** Ends once the store's leftover fresh copies are swept; no point is taken before. */
  private readonly swept: Promise<void>

  /** Held for the sweep and for each point's take, so a second live bridge on this store never sweeps a copy in the making. */
  private readonly lock: StoreLock

  constructor(readonly deps: UndoDeps) {
    this.lock = new StoreLock(deps.undoDir, deps.startOf)
    // undo switched off: nothing in the store is touched
    this.swept = (UNDO.on ? this.sweep() : Promise.resolve()).catch((e) =>
      deps.log.warn('undo store not swept', { error: (e as Error).message }),
    )
  }

  private async sweep(): Promise<void> {
    if (!this.lock.tryHold()) {
      this.deps.log.info('undo store sweep skipped: another bridge holds the store lock')
      return
    }
    try {
      await sweepFreshCopies(this.deps.points, this.deps.undoDir)
    } finally {
      this.lock.release()
    }
  }

  /** Resolves once the start-up sweep is over. */
  ready(): Promise<void> {
    return this.swept
  }

  /** Runs `fn` on these threads' chain: no point is taken, recorded or pruned for them until it ends. */
  exclusive<T>(threads: readonly string[], fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      void this.chain.run(threads, () => fn().then(resolve, reject))
    })
  }

  /**
   * The bridge is stopping: every hold that is waiting ends now, its snapshot is stopped, and no row is written for it (a
   * turn that never started has nothing to undo, and the next bridge takes the point when the message is replayed). A hold
   * asked for after this ends at once, the same way. The caller tells a hold given up from one that ran out by looking at
   * the bridge's `closing` flag (stopping.ts), because both resolve.
   */
  abandon(): void {
    this.abandoned = true
    for (const end of [...this.holds]) end()
  }

  /**
   * Resolves once the point is recorded, or after the hold; retention runs after that, off the delivery path. Never
   * rejects. With no folder there is nothing to wait for: it resolves at once and the rows say not_saved.
   */
  before(t: UndoTurn): Promise<void> {
    const last = t.messages.at(-1)
    if (!last) return Promise.resolve()
    if (this.abandoned || !UNDO.on) return Promise.resolve() // switched off: no point, no row and nothing pruned
    const ac = new AbortController()
    let late = false
    let gaveUp = false
    let recorded = () => {}
    const held = new Promise<void>((res) => {
      recorded = res
    })
    const threads = [...new Set(t.messages.map((m) => m.thread))]
    const work = this.chain.run(threads, () =>
      this.take(t, last, { signal: ac.signal, isLate: () => late, isAbandoned: () => gaveUp, recorded }).catch((e) =>
        this.deps.log.warn('undo point not recorded', { error: (e as Error).message }),
      ),
    )
    void work.then(() => recorded())
    if (!t.folder) return Promise.resolve()
    return new Promise((resolve) => {
      const giveUp = () => {
        gaveUp = true
        ac.abort()
        end()
      }
      const end = () => {
        this.holds.delete(giveUp)
        this.deps.clock.clearTimeout(timer)
        resolve()
      }
      const timer = this.deps.clock.setTimeout(() => {
        late = true
        ac.abort()
        end()
      }, UNDO_HOLD_MS)
      this.holds.add(giveUp)
      void held.then(end)
    })
  }

  private async take(
    t: UndoTurn,
    last: { id: string; thread: string },
    o: { signal: AbortSignal; isLate: () => boolean; isAbandoned: () => boolean; recorded: () => void },
  ): Promise<void> {
    await this.swept
    let held = this.lock.tryHold()
    // A fresh copy is what another bridge's sweep could remove while its row is not written, so a take that needs one waits
    // for the lock (a sweep is short) and, when it never comes, makes none. Any other take goes on without the lock.
    if (!held && t.replace) {
      const { tries, gapMs } = this.deps.lockWait ?? { tries: 100, gapMs: 25 }
      for (let i = 0; i < tries && !held && !o.isAbandoned(); i++) {
        await new Promise<void>((r) => setTimeout(r, gapMs))
        held = this.lock.tryHold()
      }
    }
    try {
      await this.takeLocked(t, last, o, held)
    } finally {
      if (held) this.lock.release()
    }
  }

  private async takeLocked(
    t: UndoTurn,
    last: { id: string; thread: string },
    o: { signal: AbortSignal; isLate: () => boolean; isAbandoned: () => boolean; recorded: () => void },
    locked: boolean,
  ): Promise<void> {
    const { points, clock } = this.deps
    if (o.isAbandoned()) return // the bridge started to stop while this waited its turn on the thread's chain
    const at = clock.now()
    const had = t.messages.map((m) => points.get(m.id))
    // a point is taken once per message: one that has a row was handed over before (a replay after a crash, a route
    // seen twice), and its turn may have run since. Only a move to another folder takes a new one.
    if (!t.replace && had.some((r) => r)) {
      // the others in the same turn: a point taken now could hold edits of a turn that already ran
      t.messages.forEach((m, i) => {
        if (!had[i])
          points.record({
            message_id: m.id,
            thread_id: m.thread,
            turn: last.id,
            snapshot: { state: 'not_saved', kind: 'copy', root: t.folder ?? '', why: 'handed over before' },
            at,
          })
      })
      this.deps.changed?.(t.messages.filter((_, i) => !had[i]).map((m) => m.id))
      return
    }
    const env = cleanEnv(this.deps.env ?? process.env)
    const store = await realpathOrAncestor(this.deps.undoDir)
    const release = (p: PointLocation) =>
      releasePoint(p, { run: runCommandAsync, env, store, timeoutMs: RELEASE_TIMEOUT_MS }).catch(() => false)
    let s: Snapshot
    if (!t.folder) s = { state: 'not_saved', kind: 'copy', root: '', why: 'the folder is not known' }
    else {
      try {
        if (t.replace === 'elsewhere' && had.every((r) => r?.root)) {
          // An ignored folder needs a copy and a nested repo has its own Git root. Neither is saved by the parent.
          const top = await snapshotGitRoot(t.folder, env, o.signal)
          const kind = top ? 'git' : 'copy'
          const here = await realpathOrAncestor(top ?? t.folder)
          // A not_saved row can carry the folder as it was given, links and all.
          const roots = await Promise.all(had.map((r) => (r?.kind === kind ? realpathOrAncestor(r.root) : undefined)))
          if (roots.every((root) => root === here)) return
        }
        if (t.replace && !locked) throw new Error('the undo store is busy: no fresh copy was made')
        s = await (this.deps.snapshot ?? snapshotFolder)({
          folder: t.folder,
          thread: last.thread,
          turn: last.id,
          ...(t.replace ? { fresh: true } : {}),
          undoDir: this.deps.undoDir,
          env,
          signal: o.signal,
          warn: (msg, fields) => this.deps.log.warn(msg, fields),
        })
      } catch (e) {
        s = { state: 'not_saved', kind: 'copy', root: t.folder, why: (e as Error).message }
      }
    }
    if (o.isAbandoned()) {
      // the bridge is stopping and this message was not handed over: no row, so the next bridge takes its own point when the
      // message is replayed (a row here would make that one "handed over before"). A normal point is left where it is, not
      // released: the next bridge's point for this turn has the same name and takes its place, and a release from here
      // could remove that one. A fresh point (a reroute) has a random name no later point can share, so it is released.
      if (t.replace && s.state === 'ready') await release(location(s, last.id))
      return
    }
    if (o.isLate()) {
      // delivery went ahead without it: the turn may already have changed the folder
      if (s.state === 'ready') await release(location(s, last.id))
      s = { state: 'not_saved', kind: s.kind, root: s.root, why: 'not saved in time' }
    }
    const before = t.replace ? had : []
    // the point's time is when the snapshot ended: a file born after it is the turn's (restore.ts reads birth times)
    const takenAt = clock.now()
    for (const m of t.messages)
      points.record(
        { message_id: m.id, thread_id: m.thread, turn: last.id, snapshot: s, at: takenAt },
        { replace: Boolean(t.replace) },
      )
    o.recorded() // delivery goes ahead now; what follows is clean-up
    this.deps.changed?.(t.messages.map((m) => m.id))
    // a replaced point that this one did not overwrite (another folder, or this one failed) would be left behind
    const released = new Set<string>()
    for (const old of before) {
      if (old?.state !== 'ready' || overwrites(s, old)) continue
      const key = `${old.root}\0${old.ref}\0${old.path}`
      if (released.has(key)) continue
      // another message may still restore from it (a backlog shares one point): it goes with the last row that names it
      if (points.isShared(old)) continue
      released.add(key)
      await release(old)
    }
    for (const thread of new Set(t.messages.map((m) => m.thread)))
      await points
        .prune(thread, {
          undoDir: this.deps.undoDir,
          env,
          onDrop: (id) => this.deps.changed?.([id]),
          ...(this.deps.keep ? { keep: this.deps.keep } : {}),
        })
        .catch((e) => this.deps.log.warn('undo points not pruned', { error: (e as Error).message }))
  }
}

function location(s: Snapshot & { state: 'ready' }, turn: string): PointLocation {
  return s.kind === 'git'
    ? { kind: 'git', root: s.root, ref: s.ref, commit_id: s.commit, path: null, turn }
    : { kind: 'copy', root: s.root, ref: null, commit_id: null, path: s.path, turn }
}

/** The new point took the old one's place on disk (same ref in the same repo, or the same copy folder). */
function overwrites(s: Snapshot, old: UndoPointRow): boolean {
  if (s.state !== 'ready' || s.kind !== old.kind) return false
  return s.kind === 'git' ? s.root === old.root && s.ref === old.ref : s.path === old.path
}
