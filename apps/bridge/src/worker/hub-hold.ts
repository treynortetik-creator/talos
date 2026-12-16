// A thread session's send while the main bridge is away. The hub link drops for about a minute and a half when Main restarts
// (the supervisor stops it and starts it again), and nothing about that is "Talos isn't running": the session waits for the hub,
// up to one budget per tool call, and sends then. What it can know is only this: the Talos app's own heartbeat (workers.json) is
// fresh, and where the supervisor writes run/main-state, what that says. It cannot tell a restart from a Main that is stuck, so a
// wait that ran out once makes the next sends fail at once until the hub says welcome again (HubClient.gaveUp), and the words never
// promise that it IS restarting or that the message will be delivered.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { mainStateOf, readWorkersFile, supervisorFresh } from '@talos-app/protocol'
import { callNote } from '../call-note.ts'
import { MAIN_STATE_FRESH_MS } from '../health/monitor.ts'
import { MAIN_STATE_FILE } from '../supervisor/main-state.ts'

/** The longest one tool call waits for the main bridge, over all its steps. A restart takes about 100 s. */
/** The flag the supervisor writes when the owner stops Main (supervisor/cli.ts SUPERVISOR_FILES.stopped). */
const OWNER_STOPPED_FILE = 'supervisor-stopped'

export const HOLD_CAP_MS = 180_000
/** Room kept under the tool timeout for the work that follows a wait: the answer to travel back, and the margin of a slow machine. */
const HOLD_TIMEOUT_MARGIN_MS = 15_000
const HOLD_POLL_MS = 1_000
/** How often the caller hears that the message is still held. */
const HOLD_NOTE_EVERY_MS = 15_000
/** A state that is not a start or a run (stopped, a first-start screen) must last this long before it counts as "down". */
export const HOLD_IDLE_GRACE_MS = 15_000
/** A frame is put on the hub at most this often per call: a link that drops between the wait and the write is waited on again. */
export const HOLD_MAX_SENDS = 4
/** Refusals of a hello that can pass by themselves (the hub is not live yet, an older session is still closing, the plain-hello retry). */
const TRANSIENT_REFUSALS = new Set(['worker_unavailable', 'bad_frame'])

/**
 * The cap, kept under Claude Code's MCP tool timeout when one is set in this process's environment (MCP_TOOL_TIMEOUT, in ms: a
 * project's settings may set it, thread-folder-settings.json) by `afterMs` (what a step can still take after the wait: an ack or
 * an rpc's own timeout) plus a margin. Unset, Claude Code's default is hours, far above the cap. 0 means "do not wait at all".
 */
export function holdCapMs(env: Record<string, string | undefined> = process.env, afterMs = 0): number {
  const limit = Number(env.MCP_TOOL_TIMEOUT)
  if (!env.MCP_TOOL_TIMEOUT || !Number.isFinite(limit) || limit <= 0) return HOLD_CAP_MS
  return Math.max(0, Math.min(HOLD_CAP_MS, limit - HOLD_TIMEOUT_MARGIN_MS - afterMs))
}

/** `owner_stopped`: the owner stopped Main (the supervisor's flag file), so nothing is on its way. */
export type Verdict = 'restarting' | 'idle' | 'app_down' | 'owner_stopped'

export type HoldDeps = {
  now(): number
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  /** What the files say about Main, read again at every poll. */
  verdict(): Verdict
  note(text: string): void
  capMs: number
  pollMs: number
  noteEveryMs: number
  idleGraceMs: number
}

export type HoldOutcome =
  | { back: true; heldMs: number }
  /** `down`: nothing says Main is on its way (or the hub said no to this session); `cap`: the wait ran out; `cancelled`: the call ended. */
  /** `sticky`: the next waits should not start (a full wait ran out, or the state stayed idle): HubClient remembers it until a welcome. */
  | { back: false; why: 'down' | 'cap' | 'cancelled'; heldMs: number; sticky?: true }

export type HoldHub = {
  readonly connected: boolean
  readonly lastRefusal?: { code: string } | undefined
  readonly closed?: boolean
  readonly gaveUp?: boolean
}

/** Waits until `hub` is connected, for at most `capMs`. Returns at once when it is already up. */
export async function holdForHub(
  hub: HoldHub,
  d: HoldDeps,
  o: { capMs?: number; signal?: AbortSignal } = {},
): Promise<HoldOutcome> {
  const capMs = o.capMs ?? d.capMs
  const t0 = d.now()
  let lastNote = Number.NEGATIVE_INFINITY
  let idleSince: number | undefined
  for (;;) {
    const held = Math.max(0, d.now() - t0)
    if (o.signal?.aborted || hub.closed) return { back: false, why: 'cancelled', heldMs: held }
    if (hub.connected) return { back: true, heldMs: held }
    // a wait that already ran out with no welcome since, or a hub that said a lasting no to this session: waiting will not change that
    if (hub.gaveUp || capMs <= 0) return { back: false, why: 'down', heldMs: held }
    if (hub.lastRefusal && !TRANSIENT_REFUSALS.has(hub.lastRefusal.code))
      return { back: false, why: 'down', heldMs: held }
    const v = d.verdict()
    if (v === 'app_down' || v === 'owner_stopped') return { back: false, why: 'down', heldMs: held }
    if (v === 'idle') {
      idleSince ??= d.now()
      if (d.now() - idleSince >= d.idleGraceMs) return { back: false, why: 'down', heldMs: held, sticky: true }
    } else idleSince = undefined
    if (held >= capMs) return { back: false, why: 'cap', heldMs: held, sticky: true }
    if (held - lastNote >= d.noteEveryMs) {
      lastNote = held
      d.note(
        `Talos's main session isn't answering yet; holding your message for up to ${Math.round(capMs / 1000)} s (${Math.round(held / 1000)} s so far).`,
      )
    }
    await d.sleep(Math.min(d.pollMs, capMs - held), o.signal)
  }
}

export const realHold = (verdict: () => Verdict): HoldDeps => ({
  // monotonic: the budget is elapsed time, so a wall clock set back (or forward) while a send waits cannot stretch or shorten it
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve()
      const done = () => {
        clearTimeout(t)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const t = setTimeout(done, ms)
      t.unref?.()
      signal?.addEventListener('abort', done, { once: true })
    }),
  verdict,
  note: callNote,
  capMs: holdCapMs(),
  pollMs: HOLD_POLL_MS,
  noteEveryMs: HOLD_NOTE_EVERY_MS,
  idleGraceMs: HOLD_IDLE_GRACE_MS,
})

/**
 * What the files say about Main right now, from what the supervisor writes. `app_down`: the supervisor's heartbeat (workers.json)
 * is not fresh, so the Talos app is not running. Otherwise, where it writes run/main-state (Linux, Windows) and that file is
 * fresh: `starting`, `running` and `waiting:dev_channels` (the one screen the supervisor answers by itself at every restart) are
 * `restarting`; with the owner's stop flag present it is `owner_stopped` (down at once); `stopped` (a restart passes through it), `signin` and the other `waiting:*` are `idle`, which counts as down only
 * after a grace (holdForHub). No main-state (a Mac) or a stale one: `restarting`, bounded by the cap. A Mac's `main_pane_pid` in
 * workers.json is 0 both while Main restarts and while it is stopped, so it cannot tell them apart and is not read.
 */
export function mainVerdict(home: string, nowMs: number): Verdict {
  try {
    const f = join(home, 'workers.json')
    const st = statSync(f)
    if (!st.isFile() || st.size > 4_000_000) return 'app_down'
    if (!supervisorFresh(readWorkersFile(readFileSync(f, 'utf8')), nowMs)) return 'app_down'
  } catch {
    return 'app_down'
  }
  // the owner's Stop (the supervisor's own flag, cleared by their Start): Main will not come back by itself
  if (existsSync(join(home, OWNER_STOPPED_FILE))) return 'owner_stopped'
  try {
    const f = join(home, MAIN_STATE_FILE)
    const st = statSync(f)
    const age = nowMs - st.mtimeMs
    if (st.isFile() && st.size <= 1024 && age <= MAIN_STATE_FRESH_MS && age >= -2_000) {
      const text = readFileSync(f, 'utf8')
      const s = mainStateOf(text)
      if (s)
        return s === 'starting' || s === 'running' || /^main=waiting:dev_channels\b/.test(text) ? 'restarting' : 'idle'
    }
  } catch {
    // no main-state here (a Mac): the heartbeat is the answer
  }
  return 'restarting'
}
