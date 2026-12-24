// Ported from t3code apps/server/src/provider/Drivers/ClaudeHome.ts (claudeSignedOutMessage), commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// A sign-in that ran out in the middle of a turn. An SDK session that reads `authentication_failed` on an assistant message reports it
// here; the first report in a window is the one that tells the owner (one line), every other session in that window only joins the list
// of sessions to restart once Claude is signed in again. One window for all of them, so ten threads are one line and one card.

import { signInWay } from './checks.ts'

/** The line when a sign-in card will follow: T3's first sentence, then what Talos does about it. */
export const SIGNED_OUT_LINE =
  'Claude could not authenticate. A sign-in card is on its way to your phone; once you have signed in, this session starts again.'

/** The line when nobody took the earlier cards: the next one waits until the owner is heard from, which may be a moment away. */
const onceHeardLine = (menu: boolean) =>
  `Claude could not authenticate. Nobody used the earlier sign-in cards, so a new card can follow on your phone only once Talos has seen a message from you. If none comes within a few minutes of your message, write again. You can also ${signInWay(menu)}, then start a new thread.`

/** The line when no card can follow (no phone to take a code, or a sign-in that is backing off or did not help). */
const computerLine = (menu: boolean) =>
  `Claude could not authenticate. To sign in again, ${signInWay(menu)}, then start a new thread.`

/**
 * Which line a report earns: `card` (a sign-in card follows), `card_once_heard` (one follows once the owner is heard from) or
 * `computer` (the owner signs in on the computer). `_no_menu`: the Mac app's own sign-in would do nothing.
 */
export type ExpiryLine = 'card' | 'card_once_heard' | 'computer' | 'card_once_heard_no_menu' | 'computer_no_menu'
const LINES: Record<ExpiryLine, () => string> = {
  card: () => SIGNED_OUT_LINE,
  card_once_heard: () => onceHeardLine(true),
  computer: () => computerLine(true),
  card_once_heard_no_menu: () => onceHeardLine(false),
  computer_no_menu: () => computerLine(false),
}
export const expiryText = (k: ExpiryLine): string => LINES[k]()

/** What `AuthExpiry.take` hands back: the reports to act on, as of one moment. */
export type ExpirySnapshot = { seq: number; main: boolean; threads: string[] }

export class AuthExpiry {
  // Main is its own flag, not a name in the set: a thread may be called anything, "main" included
  private readonly threadIds = new Map<string, { seq: number; at: number }>()
  private mainFlag: { seq: number; at: number } | null = null
  private toldAt: number | null = null
  private seq = 0

  constructor(
    private readonly now: () => number = Date.now,
    private readonly windowMs = 10 * 60_000,
  ) {}

  private stamp() {
    return { seq: ++this.seq, at: this.now() }
  }

  private first(): boolean {
    if (this.toldAt !== null && this.now() - this.toldAt < this.windowMs) return false
    this.toldAt = this.now()
    return true
  }

  /**
   * A thread session read it. True when this report is the first in the window: the one that says the line. `keep` false: the owner
   * is told to sign in on the computer, so nothing is held for a later login (their sign-in there is theirs).
   */
  report(thread: string, keep = true): boolean {
    if (keep) this.threadIds.set(thread, this.stamp())
    return this.first()
  }

  /** Main read it (same window as the threads). */
  reportMain(keep = true): boolean {
    if (keep) this.mainFlag = this.stamp()
    return this.first()
  }

  /** The thread sessions waiting for a sign-in. */
  threads(): string[] {
    return [...this.threadIds.keys()]
  }

  main(): boolean {
    return this.mainFlag !== null
  }

  /** The reports as of now. `clear(snapshot)` forgets exactly these, and not a report that comes in after. */
  take(): ExpirySnapshot {
    return { seq: this.seq, main: this.mainFlag !== null, threads: this.threads() }
  }

  /** Reports older than the window are no longer news: the owner may have signed in on the computer meanwhile. */
  lapse(): void {
    const old = this.now() - this.windowMs
    for (const [t, e] of this.threadIds) if (e.at <= old) this.threadIds.delete(t)
    if (this.mainFlag && this.mainFlag.at <= old) this.mainFlag = null
  }

  /** Forgets what was handed back (entries stamped no later than the snapshot). No argument: all of it. */
  clear(only?: ExpirySnapshot): void {
    if (!only) {
      this.threadIds.clear()
      this.mainFlag = null
    } else {
      if (only.main && this.mainFlag && this.mainFlag.seq <= only.seq) this.mainFlag = null
      for (const t of only.threads) if ((this.threadIds.get(t)?.seq ?? Infinity) <= only.seq) this.threadIds.delete(t)
    }
    // A completed sign-in opens a fresh window unless a later report is still waiting.
    if (this.threadIds.size === 0 && this.mainFlag === null) this.toldAt = null
  }
}

/**
 * The hook for an SDK thread's messages: an assistant message whose `error` is `authentication_failed` is reported, and the owner is
 * told the line `report` chooses (null: not the first in the window). Never throws (a report never stops a session).
 * True when the line was told, false otherwise: only a told line is the owner's one line for the turn.
 */
export function watchAuthExpiry(
  report: (thread: string) => ExpiryLine | null,
  say: (thread: string, text: string) => void,
): (thread: string, m: { type?: unknown; error?: unknown }) => boolean {
  return (thread, m) => {
    if (m.type !== 'assistant' || m.error !== 'authentication_failed') return false
    try {
      const k = report(thread)
      if (k) say(thread, expiryText(k))
      return k !== null
    } catch {
      return false // nothing here may stop the stream
    }
  }
}
