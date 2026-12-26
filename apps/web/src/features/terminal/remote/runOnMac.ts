// The play button on a command, from a phone or a browser: the tap opens the shell of the third card (a signed `term.open`) and the
// command goes in as that shell's first keys (signed `term.input`, session.ts), exactly as if the owner had pasted it. There is no
// other way in, and the Mac, the bridge and the relay cannot tell it from typing.
//
// The tap hands the command over in this page's memory, under a one-time token the navigation carries. A link, a notification, a
// reload, Back or the menu has no such token, so none of them can start one; what waits is dropped by the next visit.
//
// The Mac pane's rules (docs/TERMINAL-PANE.md), from what the page can see: the shell must be at its line editor (it has asked for
// bracketed paste, on the normal screen, and has gone quiet), Ctrl+C clears its line, it must answer and be back there, and only
// then goes ONE bracketed paste and one Return. The Return is the last byte and frames go one at a time, each after the last was
// taken, so a command that loses a piece is never run. What the page cannot see is whether a program the owner's own profile
// started holds the terminal: the Mac pane asks the kernel for that.
import { newUlid, runText } from '@talos-app/protocol'

/** A screen that takes longer than this to open gets nothing: the owner has moved on. */
export const HANDOVER_MS = 30_000
let waiting: { token: string; script: string; at: number } | null = null

/** The tap. Returns the token for the navigation, or null for a script that cannot be a Run (hidden or control characters, too long). */
export function handOver(script: string): string | null {
  if (runText(script, '') === null) return null
  const token = newUlid()
  waiting = { token, script, at: Date.now() }
  return token
}

/** The Terminal screen opened with `token` (from the navigation, or nothing): the command it stands for, once. */
export function takeOver(token: unknown): string | null {
  const w = waiting
  waiting = null
  return w !== null && w.token === token && Date.now() - w.at < HANDOVER_MS ? w.script : null
}

/** How long a shell may take to reach its first prompt (a slow profile, a question it asks), then to answer Ctrl+C. */
export const PROMPT_WAIT_MS = 20_000
export const CLEAR_WAIT_MS = 5_000
/** Longer than the Mac pane's 50 ms: here the output crosses a network. */
export const QUIET_MS = 250

/** `waiting` for the prompt, `sending` the command, then `ran`, `busy` (nothing was written) or `cut` (it did not arrive whole: not run). */
export type RunPhase = 'waiting' | 'sending' | 'ran' | 'busy' | 'cut'

export type ShellRunDeps = {
  script: string
  /** The terminal says: bracketed paste is on, on the normal screen, and everything received has been drawn. */
  atPrompt(): boolean
  /** How many pieces of output so far, and when the last one came. */
  output(): { count: number; at: number }
  /** Keys not yet taken by the Mac, keys that never left, and how many pieces of output there were when this last changed. */
  keys(): { waiting: number; notSent: number; output: number }
  send(bytes: Uint8Array): boolean
  onPhase(p: RunPhase): void
  now(): number
}

const enc = new TextEncoder()

export class ShellRun {
  phase: RunPhase = 'waiting'
  private until: number
  /** Ctrl+C went: null until the Mac took it, then how much output there was at that moment. */
  private cleared: { count: number | null } | null = null
  private held: Uint8Array[] = []

  constructor(private d: ShellRunDeps) {
    this.until = d.now() + PROMPT_WAIT_MS
  }

  /** The owner's own keys: they pass (a profile may ask something), but from Ctrl+C until the command is in they wait their turn. */
  type(bytes: Uint8Array): boolean {
    if (!this.cleared || (this.phase !== 'waiting' && this.phase !== 'sending')) return this.d.send(bytes)
    this.held.push(bytes)
    return true
  }

  /** Looks once; the screen calls it many times a second while the shell is open. */
  tick(): void {
    const { d } = this
    const keys = d.keys()
    if (this.phase === 'sending') {
      if (keys.notSent > 0) this.finish('cut')
      else if (keys.waiting === 0) this.finish('ran')
      return
    }
    if (this.phase !== 'waiting') return
    const now = d.now()
    const out = d.output()
    const ready = keys.waiting === 0 && d.atPrompt() && now - out.at >= QUIET_MS
    if (this.cleared && this.cleared.count === null && keys.waiting === 0) {
      if (keys.notSent > 0) this.finish('busy')
      else this.cleared.count = keys.output // what came after that moment is the shell's answer
      return
    } else if (!this.cleared && ready) {
      this.cleared = { count: null }
      this.until = now + CLEAR_WAIT_MS
      d.send(Uint8Array.of(0x03))
      return
    } else if (this.cleared && this.cleared.count !== null && ready && out.count > this.cleared.count) {
      this.set('sending')
      d.send(enc.encode(`\x1b[200~${d.script.replace(/\n$/, '')}\x1b[201~\r`))
      return
    }
    if (now >= this.until) this.finish('busy')
  }

  private finish(p: RunPhase) {
    this.set(p)
    if (p !== 'cut') for (const b of this.held.splice(0)) this.d.send(b)
  }
  private set(p: RunPhase) {
    this.phase = p
    this.d.onPhase(p)
  }
}
