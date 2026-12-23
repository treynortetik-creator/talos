// $TALOS_APP_HOME/schedules-meta.json (docs/SCHEDULES.md S3.5): Talos-only facts (a job's result thread) and display
// caches (offers, in-flight runs, finished-run summaries). Mode 0600, tmp + rename, ONE writer: the live, gated bridge.
// It holds NO approval state (N1): deleting or editing it can lose a result thread or an offer timestamp, never an
// approval, and every loss falls back safely (default_thread; the job is offered again; the orphan sweep reads Chronos).
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { HeartbeatResultT } from '@talos-app/protocol'
import { readJsonFile, writeJsonAtomic } from '../fsutil.ts'

export const SIDECAR_RETENTION_MS = 8 * 24 * 3600_000
const MAX_RUNS = 200

export type Offer = {
  id: string
  ds: string
  run_id: string
  fire_at: string | null
  window_ends: string | null
  trigger: 'clock' | 'run_now'
  again: boolean
  /** What the notification carried; the claim re-reads the approved text and refuses on a mismatch (review R4). */
  content_hash?: string
  /** The bridge instance that sent it; a restart offers it again (the old session is gone). */
  instance: string
  /** Job memory: what this run was given (a hash of the job text and the memory's epoch). Only a run holding both may save. */
  memory_binding?: string
  memory_epoch?: string
  at: number
  /**
   * Set when the session answered this offer with SKIP before any claim was made (the job was paused, on hold, not due):
   * the offer no longer stands, so the runner may offer the job again if Chronos lists it as due. Absent in a sidecar an
   * older bridge wrote, which reads as "still offered", the old behaviour.
   */
  released?: { at: number; why: string }
  /** How many offers of this job and slot were given back so far (a SKIP or a failed try), this one included. Caps the re-offers. */
  skips?: number
  /** How many of those were tries that failed (a refused send, a claim that threw), not SKIPs: the count the owner is told. */
  fails?: number
  /** When its approved text changed and a new offer was made in its place: this run id starts nothing any more (#1616). */
  replaced?: number
  /** The owner was told this run did not start (every send threw): a session that did receive it must not claim it later. */
  given_up?: boolean
}
/** After this many given-back offers of one job and slot the runner stops offering it: a job that always skips must not ask once a minute. */
export const MAX_SKIPS_PER_SLOT = 3
export type Inflight = {
  id: string
  ds: string
  fire_at: string | null
  instance: string
  claimed_at: number
  /** How much of the time since `claimed_at` the Mac was asleep: it does not count towards the run's time-out (run-sleep.ts). */
  asleep_ms?: number
  /** Set when the run was closed (finished, timed out, or ended by a restart); kept so a late done can still be answered. */
  closed?: string
}
export type RunNote = {
  id: string
  ds: string
  started_at: string
  trigger: 'clock' | 'run_now'
  status?: 'ok' | 'failed' | 'timed_out' | 'session_ended' | 'running' | 'skipped'
  /** A heartbeat slot that did not run because the earlier wake still held the claim: no source was read. */
  busy?: boolean
  /** The bridge sent the agent a wake for this run (whatever the run's outcome says: a failed source makes it `partial`). */
  wake?: boolean
  summary?: string
  late_note?: string
  /** The agent's finish whose Chronos answer was lost: if Chronos later says `late`, this is the outcome Chronos holds. */
  finish_sent?: { status: 'ok' | 'failed'; summary: string }
  /**
   * The bridge gave this run to Main because the thread's own session could not take it (the deaf-thread alarm): it ran in Main,
   * not in the thread. The history says so, so a check that only reads "done" cannot mistake it for the thread's own run.
   */
  ran_in_main_for?: { thread: string; name: string }
  report?: string
  finished_at?: string
  duration_s?: number
  /** A heartbeat run's result: the outcome and, per source, ok / ms / unreadable / error (never item text). */
  heartbeat?: HeartbeatResultT
  at: number
}

/** "Ran in Main, not in <thread>." in front of a run's own summary (280 characters at most, as every summary is). */
export function withMainMark(n: Pick<RunNote, 'ran_in_main_for' | 'summary'>): string | undefined {
  const m = n.ran_in_main_for
  if (!m) return n.summary
  const mark = `Ran in Main, not in ${m.name}.`
  return n.summary ? `${mark} ${n.summary}`.slice(0, 280) : mark
}

/**
 * The day's one repair of a failed job (service-repair.ts). The key is `repair|<job>|<owner's local date>`: its existence is the count,
 * so a restart cannot give a second one. `deadline_at` is when the owner is told if no good run has followed the wake.
 */
export type Repair = {
  job: string
  name: string
  day: string
  /** The run key of the failure that woke Main (for the alert's key). */
  ds: string
  status: string
  woke_at: number
  deadline_at: number
  /** waiting: Main was woken and the deadline is open. repaired: a good run followed. alerted: the owner was told instead. */
  state: 'waiting' | 'repaired' | 'alerted'
  /** When Main's one rerun was started (schedule_rerun): a second call for the same repair is refused. */
  rerun_at?: number
  /** Why that rerun may not have run: its start broke after the job may already have been offered or started. Main is told. */
  rerun_error?: string
}

export type SidecarData = {
  adapter: string
  jobs: Record<string, { thread_id: string | null; memory?: true; epoch?: string }>
  offers: Record<string, Offer>
  inflight: Record<string, Inflight>
  runs: Record<string, RunNote>
  /** Failure/hold notices already sent, so a restart does not repeat them. key -> at */
  notified: Record<string, number>
  /** Background runs whose result and notepad were already taken into a job's memory, so a restart never counts one twice. job.run id -> at */
  ingested: Record<string, number>
  /** The day's one repair of a failed job, with its deadline. key -> entry. A sidecar an older bridge wrote has none. */
  repairs: Record<string, Repair>
}

const empty = (): SidecarData => ({
  adapter: 'chronos',
  jobs: {},
  offers: {},
  inflight: {},
  runs: {},
  notified: {},
  ingested: {},
  repairs: {},
})

export class Sidecar {
  private data: SidecarData
  readonly path: string
  /** Memory is ahead of the file: a write failed or was refused. `flush()` writes it out. */
  private dirty = false

  /** `canWrite` is the liveness gate (S3.2): checked on EVERY write. `onWriteError` hears a write that failed. */
  constructor(
    home: string,
    private readonly canWrite: () => boolean,
    private readonly onWriteError: (e: Error) => void = () => {},
  ) {
    this.path = join(home, 'schedules-meta.json')
    this.data = this.read()
  }

  private read(): SidecarData {
    const raw = readJsonFile<Partial<SidecarData>>(this.path)
    const d = empty()
    if (raw && typeof raw === 'object') {
      for (const k of Object.keys(d) as Array<keyof SidecarData>) {
        const v = (raw as Record<string, unknown>)[k]
        if (v !== undefined && typeof v === typeof d[k]) (d as Record<string, unknown>)[k] = v
      }
    }
    return d
  }

  /** Re-reads the file (another process may have written the thread). Reads need no gate. */
  reload() {
    this.data = this.read()
  }

  get all(): Readonly<SidecarData> {
    return this.data
  }

  /**
   * Writes only for the live, gated bridge. Returns false when the gate said no or the disk refused; either way the file is
   * behind memory until `flush()` (the runner calls it every tick) or the next save gets it out. It never throws: a full
   * disk must not abort the run or offer that was being recorded.
   */
  private save(): boolean {
    if (!this.canWrite()) {
      this.dirty = true
      return false
    }
    try {
      writeJsonAtomic(this.path, this.data, 0o600)
      this.dirty = false
      return true
    } catch (e) {
      this.dirty = true
      this.onWriteError(e as Error)
      return false
    }
  }

  /** Saves a change already made in memory; when the write fails the change is undone, so memory never claims what the file lacks. */
  private commit(undo: () => void): boolean {
    if (this.save()) return true
    undo()
    return false
  }

  /** Writes what an earlier failed or refused save left behind. True when the file is up to date. */
  flush(): boolean {
    return !this.dirty || this.save()
  }

  /** Every job the sidecar holds a thread for. */
  jobThreads(): Record<string, { thread_id: string | null; memory?: true; epoch?: string }> {
    return this.data.jobs
  }
  threadOf(id: string): string | null {
    return this.data.jobs[id]?.thread_id ?? null
  }
  setThread(id: string, thread: string | null): boolean {
    // Gate first: memory must not change when the save is refused.
    if (!this.canWrite()) return false
    const before = this.data.jobs[id]
    this.data.jobs[id] = { ...before, thread_id: thread }
    return this.commit(() => {
      if (before) this.data.jobs[id] = before
      else delete this.data.jobs[id]
    })
  }
  /** Job memory is on for this job (docs/SCHEDULES.md S3.8). Off when there is no entry, so a lost sidecar never turns it on. */
  memoryOf(id: string): boolean {
    return this.data.jobs[id]?.memory === true
  }
  /** The epoch of this job's memory: random, new each time memory is switched on and after every wipe. Undefined when it is off. */
  memoryEpoch(id: string): string | undefined {
    const j = this.data.jobs[id]
    return j?.memory === true ? j.epoch : undefined
  }
  setMemory(id: string, on: boolean): boolean {
    // Gate first: memory must not change when the save is refused.
    if (!this.canWrite()) return false
    const before = this.data.jobs[id]
    const { memory: _m, epoch: _e, ...rest } = before ?? { thread_id: null }
    this.data.jobs[id] = on ? { ...rest, memory: true, epoch: randomUUID() } : rest
    return this.commit(() => {
      if (before) this.data.jobs[id] = before
      else delete this.data.jobs[id]
    })
  }
  /** Moves the epoch of a job that has memory on (a wipe happened). Nothing to move for a job with it off. */
  bumpEpoch(id: string): boolean {
    const before = this.data.jobs[id]
    if (before?.memory !== true) return true
    if (!this.canWrite()) return false
    this.data.jobs[id] = { ...before, epoch: randomUUID() }
    return this.commit(() => {
      this.data.jobs[id] = before
    })
  }
  /** A new job's entry: it REPLACES whatever the sidecar held for that id, so nothing of an earlier job carries over. */
  createJob(id: string, thread: string | null, memory: boolean): boolean {
    // Gate first: memory must not change when the save is refused.
    if (!this.canWrite()) return false
    const before = this.data.jobs[id]
    this.data.jobs[id] = memory ? { thread_id: thread, memory: true, epoch: randomUUID() } : { thread_id: thread }
    return this.commit(() => {
      if (before) this.data.jobs[id] = before
      else delete this.data.jobs[id]
    })
  }
  forgetJob(id: string): boolean {
    // Gate first: memory must not change when the save is refused.
    if (!this.canWrite()) return false
    const before = this.data.jobs[id]
    delete this.data.jobs[id]
    return this.commit(() => {
      if (before) this.data.jobs[id] = before
    })
  }

  /**
   * The clock offer for (id, ds), if any. With `fireAt`, only one made for that fire time: a job moved to a later time the
   * same day keeps its `ds`, and the offer of the old time must not stand in for the new one.
   */
  offerFor(id: string, ds: string, fireAt?: string | null): Offer | undefined {
    const o = this.data.offers[`${id}|${ds}`]
    return fireAt && o?.fire_at && o.fire_at !== fireAt ? undefined : o
  }
  offerByRun(runId: string): Offer | undefined {
    return Object.values(this.data.offers).find((o) => o.run_id === runId)
  }
  /** Records the offer BEFORE the notification goes out (S3.3). */
  recordOffer(o: Offer): boolean {
    // Gate first: an offer left in memory by a refused save would make every later tick skip the job (same instance).
    if (!this.canWrite()) return false
    const key = o.trigger === 'run_now' ? o.run_id : `${o.id}|${o.ds}`
    const before = this.data.offers[key]
    this.data.offers[key] = o
    // A write that failed must not leave the offer in memory either: every later tick would skip a job that was never sent.
    return this.commit(() => {
      if (before) this.data.offers[key] = before
      else delete this.data.offers[key]
    })
  }

  /**
   * The offer of `runId` ended and nothing was claimed: mark it released, with the reason. `failed` says the try itself
   * failed (a refused send, a claim that threw); without it the session answered SKIP. False when there is no such offer
   * or the save was refused (the offer then still stands, as before this existed).
   */
  releaseOffer(runId: string, why: string, now: number, failed = false): boolean {
    if (!this.canWrite()) return false
    const entry = Object.entries(this.data.offers).find(([, o]) => o.run_id === runId)
    if (!entry) return false
    const [key, before] = entry
    if (before.released) return true
    this.data.offers[key] = {
      ...before,
      released: { at: now, why },
      skips: (before.skips ?? 0) + 1,
      ...(failed ? { fails: (before.fails ?? 0) + 1 } : {}),
    }
    return this.commit(() => {
      this.data.offers[key] = before
    })
  }
  /**
   * Marks the offer of `runId` as replaced. False when the save was refused (nothing changed). A Run now offer is filed
   * under its own run id, so the offer made in its place does not overwrite it: the mark does that.
   */
  setReplaced(runId: string, at: number): boolean {
    if (!this.canWrite()) return false
    const entry = Object.entries(this.data.offers).find(([, o]) => o.run_id === runId)
    if (!entry) return true
    const [key, before] = entry
    this.data.offers[key] = { ...before, replaced: at }
    return this.commit(() => {
      this.data.offers[key] = before
    })
  }
  /**
   * Mark the offer of `runId` as reported-not-started, so `schedule_run_start` refuses it. Memory changes even when the
   * file cannot (like `clearReplaced`): the refusal must hold in this process whatever the disk says.
   */
  giveUpOffer(runId: string): void {
    const entry = Object.entries(this.data.offers).find(([, o]) => o.run_id === runId)
    if (!entry) return
    const [key, before] = entry
    this.data.offers[key] = { ...before, given_up: true }
    this.save()
  }
  /** Takes the mark back: nothing was offered in its place. */
  clearReplaced(runId: string): void {
    const entry = Object.entries(this.data.offers).find(([, o]) => o.run_id === runId)
    if (!entry) return
    const [key, { replaced: _r, ...rest }] = entry
    // Memory changes even when the file cannot, so a retry really is offered; the next save writes it (#1616).
    this.data.offers[key] = rest
    this.save()
  }
  /** Every offer made for a job on one day (`day` is YYYY-MM-DD; a slot key like 2026-10-05T0945 belongs to its date). */
  offersOfDay(id: string, day: string): Offer[] {
    return Object.values(this.data.offers).filter((o) => o.id === id && o.ds.slice(0, 10) === day)
  }

  /** The id of the job a run belongs to: from its in-flight entry, else its offer. */
  jobOfRun(runId: string): { id: string; ds: string } | undefined {
    const f = this.data.inflight[runId]
    if (f) return { id: f.id, ds: f.ds }
    const o = this.offerByRun(runId)
    return o ? { id: o.id, ds: o.ds } : undefined
  }
  setInflight(runId: string, f: Inflight): boolean {
    // No gate before the memory change: run state must keep moving while the socket is down, or a finished run stays open
    // and expires as a false 'ran out of time'. The next gated save writes the whole file, so it persists on reconnect.
    this.data.inflight[runId] = f
    return this.save()
  }
  inflightOf(runId: string): Inflight | undefined {
    return this.data.inflight[runId]
  }
  /** The Mac slept for `ms`: every open run of this bridge gets that much longer. */
  addAsleep(instance: string, ms: number): void {
    // No gate before the memory change, as for setInflight: the Mac wakes with the socket down.
    const open = Object.values(this.data.inflight).filter((f) => !f.closed && f.instance === instance)
    if (!open.length) return
    for (const f of open) f.asleep_ms = (f.asleep_ms ?? 0) + ms
    this.save()
  }
  closeInflight(runId: string, status: string): boolean {
    // No gate before the memory change: run state must keep moving while the socket is down, or a finished run stays open
    // and expires as a false 'ran out of time'. The next gated save writes the whole file, so it persists on reconnect.
    const f = this.data.inflight[runId]
    if (f) f.closed = status
    return this.save()
  }

  note(runId: string): RunNote | undefined {
    return this.data.runs[runId]
  }
  setNote(runId: string, patch: Partial<RunNote> & Pick<RunNote, 'id' | 'ds'>, now: number): boolean {
    // No gate before the memory change: run state must keep moving while the socket is down, or a finished run stays open
    // and expires as a false 'ran out of time'. The next gated save writes the whole file, so it persists on reconnect.
    const cur = this.data.runs[runId]
    this.data.runs[runId] = {
      ...cur,
      ...patch,
      started_at: patch.started_at ?? cur?.started_at ?? new Date(now).toISOString(),
      trigger: patch.trigger ?? cur?.trigger ?? 'clock',
      at: cur?.at ?? now,
    }
    return this.save()
  }
  runsOf(id: string): Array<[string, RunNote]> {
    return Object.entries(this.data.runs)
      .filter(([, r]) => r.id === id)
      .sort((a, b) => (b[1].started_at < a[1].started_at ? -1 : b[1].started_at > a[1].started_at ? 1 : 0))
  }

  wasNotified(key: string): boolean {
    return key in this.data.notified
  }
  markNotified(key: string, now: number): boolean {
    // Gate first: a key set in memory by a refused save would mean the owner is never told (wasNotified says yes).
    if (!this.canWrite()) return false
    const before = this.data.notified[key]
    this.data.notified[key] = now
    return this.commit(() => {
      if (before === undefined) delete this.data.notified[key]
      else this.data.notified[key] = before
    })
  }
  /** Drops a mark so the notice it stood for can be given again; a refused save leaves it (and so is tried at the next refresh). */
  clearNotified(key: string): boolean {
    if (!(key in this.data.notified)) return true
    if (!this.canWrite()) return false
    const before = this.data.notified[key] as number
    delete this.data.notified[key]
    return this.commit(() => {
      this.data.notified[key] = before
    })
  }
  /** Marks every key in one save: all of them are on file or none is, so a failed write cannot leave half of a notice's keys. */
  markAllNotified(keys: string[], now: number): boolean {
    if (!this.canWrite()) return false
    const before = keys.map((k) => this.data.notified[k])
    for (const k of keys) this.data.notified[k] = now
    return this.commit(() => {
      keys.forEach((k, i) => {
        if (before[i] === undefined) delete this.data.notified[k]
        else this.data.notified[k] = before[i] as number
      })
    })
  }

  /** The job's repair that is still waiting, whatever day it began on: at most one is open at a time. */
  waitingRepairOf(job: string): [string, Repair] | undefined {
    return Object.entries(this.data.repairs).find(([, r]) => r.job === job && r.state === 'waiting')
  }
  repairOf(key: string): Repair | undefined {
    return this.data.repairs[key]
  }
  /** Writes the entry; false when the gate said no or the disk refused (memory is then as it was), so the caller does not act on a count the file lacks. */
  setRepair(key: string, r: Repair): boolean {
    if (!this.canWrite()) return false
    const before = this.data.repairs[key]
    this.data.repairs[key] = r
    return this.commit(() => {
      if (before === undefined) delete this.data.repairs[key]
      else this.data.repairs[key] = before
    })
  }
  clearRepair(key: string): void {
    if (!(key in this.data.repairs)) return
    const before = this.data.repairs[key] as Repair
    delete this.data.repairs[key]
    this.commit(() => {
      this.data.repairs[key] = before
    })
  }

  /** Was this background run of this job already taken into its memory? (Keyed by job and run: two jobs never share a run.) */
  ingested(job: string, runId: string): boolean {
    return `${job}.${runId}` in this.data.ingested
  }
  markIngested(job: string, runId: string, now: number): boolean {
    // Gate first: a run id set in memory by a refused save would drop that run's result for good.
    if (!this.canWrite()) return false
    const key = `${job}.${runId}`
    const before = this.data.ingested[key]
    this.data.ingested[key] = now
    return this.commit(() => {
      if (before === undefined) delete this.data.ingested[key]
      else this.data.ingested[key] = before
    })
  }

  /** Offers, in-flight entries, notes and notices older than 8 days go (S3.5). */
  prune(now: number): boolean {
    const cut = now - SIDECAR_RETENTION_MS
    let changed = false
    const drop = <T>(m: Record<string, T>, old: (v: T) => boolean) => {
      for (const [k, v] of Object.entries(m)) {
        if (old(v)) {
          delete m[k]
          changed = true
        }
      }
    }
    drop(this.data.offers, (o) => o.at < cut)
    drop(this.data.inflight, (f) => f.claimed_at < cut)
    drop(this.data.runs, (r) => r.at < cut)
    drop(this.data.notified, (at) => at < cut)
    drop(this.data.ingested, (at) => at < cut)
    // a waiting repair is never dropped: its deadline is still to come (and is two hours, far inside the retention)
    drop(this.data.repairs, (r) => r.woke_at < cut && r.state !== 'waiting')
    const runs = Object.entries(this.data.runs)
    if (runs.length > MAX_RUNS) {
      runs.sort((a, b) => a[1].at - b[1].at)
      for (const [k] of runs.slice(0, runs.length - MAX_RUNS)) delete this.data.runs[k]
      changed = true
    }
    return changed ? this.save() : true
  }
}
