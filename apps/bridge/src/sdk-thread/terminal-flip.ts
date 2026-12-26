// Terminal on demand for an SDK thread (SDK W4). An SDK thread has no pane. "Open terminal" (phone or web) asks this controller, which does
// one thing: it sets the thread's `runtime` to `cli`. The switch that already exists does the rest, at idle and in order (the runner ends
// its child after the running turn, leaves the session id and any owed message, the pane engine starts the pane with --resume). Closing the
// last view, or TERMINAL_RETURN_MS without any word from a view, sets `runtime` back to `sdk`; the same switch hands the pane's conversation
// back. No second switch and no second hold stamp: the runner owns those.
//
// Only a flip made here is flipped back. The record file keeps the deadline across a bridge restart (the timer is not a live timer: `tick`
// reads the file's deadline), and a record is dropped, never acted on, when the config no longer agrees with it (the owner set the runtime
// himself, the thread is gone, or the flip never reached the config).
import { join } from 'node:path'
import { readJsonFile, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { readSmallFile } from '../small-file.ts'

/** The one constant: how long a flipped thread stays on the CLI without any word from a terminal view before it goes back to the SDK. */
export const TERMINAL_RETURN_MS = 15 * 60_000
export const FLIP_FILE = 'terminal-flips.json'
/** The supervisor leaves this under its home while it runs with no usable tmux: no pane can start, so no terminal request may move a session to the CLI. */
export const NO_PANES_FILE = join('run', 'no-tmux')
export const noPanesMarked = (home: string) => readSmallFile(join(home, NO_PANES_FILE), 16).kind === 'data'

export type TerminalFlipPorts = {
  /** The state folder (the record file lives here, 0600). */
  home: string
  clock: { now(): number }
  /** The thread's runtime in config.json now; null: no such thread. */
  runtime(thread: string): 'sdk' | 'cli' | null
  /** Writes the thread's runtime into config.json (the existing field). false or a throw: it was not written. */
  mainSdk?(): boolean
  /** Main's pane is the Mac app's (the app's own Talos home on a Mac): the app opens it, never this flip (no lease, no switch). */
  mainPaneIsApps?(): boolean
  /** The supervisor has no tmux (NO_PANES_FILE): no flip, nothing is switched to a pane that cannot start; the open is answered as having no pane. */
  noPanes?(): boolean
  /** Another agent than Claude answers in this thread, and a pane is Claude's: its open is the ordinary one, which finds no pane. */
  anotherAgents?(thread: string): boolean
  inherited?(thread: string): boolean
  defaultOn?(): boolean
  setRuntime(thread: string, to: 'sdk' | 'cli', restoreDefault?: boolean): boolean
  /**
   * Asks the pane engine to start the thread's pane: the same entry point the Mac's Resume uses (a control wake, action `resume`, which
   * the engine turns into `startNow`). Without it nothing starts the pane: the hand-over only leaves the session id on an `off` entry.
   * A start asked while the SDK side still holds the thread is held by the engine until it has let go (a start held for the SDK).
   */
  startPane?(thread: string): void
  audit(event: string, fields?: Record<string, string>): void
}

/** `by`: who flipped it; `from`: the runtime the flip left; `wrote`: the one it wrote. A give-back happens only while the config still holds `wrote`. */
type Rec = { deadline: number; by: 'terminal'; from: 'sdk'; wrote: 'cli'; back?: true; inherited?: true }
type Records = Record<string, Rec>

const NEW = { by: 'terminal', from: 'sdk', wrote: 'cli' } as const

const mainLease = (home: string) => join(home, 'sdk-host-requests', '.main-terminal')
const mainHandover = (home: string) => join(home, 'sdk-host-requests', '.main-terminal-handover')
function leaseActive(path: string, now: number) {
  const file = readSmallFile(path, 32)
  const deadline = file.kind === 'data' ? Number(file.text) : 0
  return Number.isSafeInteger(deadline) && deadline > now && deadline <= now + TERMINAL_RETURN_MS
}

export function mainTerminalRequested(home: string, now: number) {
  return leaseActive(mainLease(home), now) || leaseActive(mainHandover(home), now)
}

/** Once Main stops its SDK bridge, page retries cannot renew the lease until the pane connects. */
export function holdMainTerminalHandover(home: string, now: number) {
  if (leaseActive(mainLease(home), now)) writeJsonAtomic(mainHandover(home), now + TERMINAL_RETURN_MS)
}

export class TerminalFlip {
  constructor(private readonly p: TerminalFlipPorts) {}

  private path = () => join(this.p.home, FLIP_FILE)

  private read(): Records {
    const raw = readJsonFile<unknown>(this.path())
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Records = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const r = v as {
        deadline?: unknown
        by?: unknown
        from?: unknown
        wrote?: unknown
        back?: unknown
        inherited?: unknown
      } | null
      // a record that does not say it is the terminal's own flip, sdk -> cli, is not one of ours: it is never acted on
      if (typeof r?.deadline !== 'number' || !Number.isFinite(r.deadline)) continue
      if (r.by !== 'terminal' || r.from !== 'sdk' || r.wrote !== 'cli') continue
      out[k] = {
        deadline: r.deadline,
        by: 'terminal',
        from: 'sdk',
        wrote: 'cli',
        ...(r.inherited === true ? { inherited: true as const } : {}),
        ...(r.back === true ? { back: true as const } : {}),
      }
    }
    return out
  }

  private write(r: Records): void {
    if (Object.keys(r).length === 0) removeFile(this.path())
    else writeJsonAtomic(this.path(), r)
  }

  private drop(thread: string): void {
    const r = this.read()
    if (!(thread in r)) return
    delete r[thread]
    this.write(r)
  }

  /**
   * The owner opened a terminal on this thread. `flipped`: the thread is (now) on the CLI by our doing, so a pane is on its way and the
   * caller waits for it. `native`: nothing of ours (a thread that is cli of its own, or unknown): the ordinary open.
   */
  open(thread: string): 'flipped' | 'native' {
    if (this.p.noPanes?.()) return 'native'
    if (thread === 'main') {
      // on the Mac app's home the SDK host would stop Main for a pane nothing starts: the ordinary open, and Main keeps running
      if (this.p.mainPaneIsApps?.()) return 'native'
      const now = this.p.clock.now()
      const opening = this.p.mainSdk?.()
      if (!opening && !mainTerminalRequested(this.p.home, now)) return 'native'
      // A pending view renews with its next signed open. A page that leaves mid-switch holds no long-lived pane.
      writeJsonAtomic(mainLease(this.p.home), now + (opening ? 30_000 : TERMINAL_RETURN_MS))
      if (!opening) removeFile(mainHandover(this.p.home))
      return 'flipped'
    }
    if (this.p.anotherAgents?.(thread)) return 'native'
    const rt = this.p.runtime(thread)
    const r = this.read()
    const now = this.p.clock.now()
    if (rt === 'cli' && r[thread]) {
      // reopening takes back a return still owed from an earlier close
      const { back: _, ...rec } = r[thread]
      r[thread] = { ...rec, deadline: now + TERMINAL_RETURN_MS }
      this.write(r)
      this.askPane(thread)
      return 'flipped'
    }
    if (rt !== 'sdk') return 'native'
    // the record first: a restart between the two writes leaves a record with the config unchanged, which `tick` drops
    r[thread] = {
      ...NEW,
      ...(this.p.inherited?.(thread) ? { inherited: true } : {}),
      deadline: now + TERMINAL_RETURN_MS,
    }
    this.write(r)
    try {
      if (this.p.setRuntime(thread, 'cli')) {
        this.p.audit('terminal_flip_to_cli', { thread })
        this.askPane(thread)
        return 'flipped'
      }
    } catch (e) {
      this.p.audit('terminal_flip_failed', { thread, error: (e as Error).message })
    }
    this.drop(thread)
    return 'native'
  }

  private askPane(thread: string): void {
    try {
      this.p.startPane?.(thread)
    } catch (e) {
      this.p.audit('terminal_pane_start_failed', { thread, error: (e as Error).message })
    }
  }

  /** Someone other than the flip set this thread's runtime (config.patch, drive config, Settings): the owner's choice wins, the record goes. */
  ownerSet(thread: string): void {
    this.drop(thread)
  }

  /** A view of this thread's terminal was alive just now: the return deadline moves on. */
  touch(thread: string): void {
    if (thread === 'main') {
      if (mainTerminalRequested(this.p.home, this.p.clock.now()))
        writeJsonAtomic(mainLease(this.p.home), this.p.clock.now() + TERMINAL_RETURN_MS)
      return
    }
    const r = this.read()
    if (!r[thread]) return
    r[thread] = { ...r[thread], deadline: this.p.clock.now() + TERMINAL_RETURN_MS }
    this.write(r)
  }

  /** The last view of this thread's terminal ended: back to the SDK now. */
  released(thread: string): void {
    if (thread === 'main') {
      removeFile(mainLease(this.p.home))
      removeFile(mainHandover(this.p.home))
      return
    }
    if (this.read()[thread]) this.giveBack(thread)
  }

  /** Called on the supervisor's tick (and after a restart): returns every thread whose deadline has passed, and drops records the config disagrees with. */
  tick(): void {
    const now = this.p.clock.now()
    for (const [thread, rec] of Object.entries(this.read())) {
      const rt = this.p.runtime(thread)
      if (rt !== 'cli')
        this.drop(thread) // the owner set it himself, the thread is gone, or the flip never reached the config
      else if ((rec.inherited && this.p.defaultOn?.() === false) || rec.back || rec.deadline <= now)
        this.giveBack(thread)
    }
  }

  /** A return that was asked for and did not reach the config: the next tick tries again, whatever the deadline says. */
  private markBack(thread: string): void {
    const r = this.read()
    if (!r[thread]) return
    r[thread] = { ...r[thread], back: true }
    this.write(r)
  }

  private giveBack(thread: string): void {
    // the config first, then the record: a failed write keeps the record, and the next tick tries again
    try {
      const rt = this.p.runtime(thread)
      const rec = this.read()[thread]
      if (!rec) return
      if (rt === 'cli' && !this.p.setRuntime(thread, 'sdk', rec.inherited === true)) {
        this.markBack(thread)
        return
      }
    } catch (e) {
      this.p.audit('terminal_return_failed', { thread, error: (e as Error).message })
      this.markBack(thread)
      return
    }
    if (this.p.runtime(thread) === 'sdk') this.p.audit('terminal_return_to_sdk', { thread })
    this.drop(thread)
  }
}
