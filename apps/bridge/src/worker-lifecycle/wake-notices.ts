// The posting of a wake reader's notices, for both readers (the pane's wake-reader.ts, the SDK's sdk-thread/control-notice.ts):
// one the relay refused is tried again on later ticks (Fable R1-2, R2-2).
import type { WakeFileT } from '@talos-app/protocol'
import type { PostOutcome } from './worker-notices.ts'

/** A notice of record the relay refused is tried again on later ticks, at most this many times in all. */
export const WAKE_NOTICE_TRIES = 5
/** A notice the relay refused is tried again after these waits (ms), then given up: WAKE_NOTICE_TRIES in all (Fable R2-2). */
export const WAKE_NOTICE_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000]

/** What Talos does by itself (`governor`, for every thread at once) is said without a push or an unread count; a tap's line has both. */
export const quietWake = (wake: Pick<WakeFileT, 'reason'>): boolean => wake.reason === 'governor'

type Owed = { thread: string; action: string; text: string; quiet: boolean; tries: number; at: number }

export class WakeNotices {
  /** Notices the relay refused, tried again once their wait is over. */
  private readonly owed: Owed[] = []
  constructor(
    private readonly d: {
      audit: (e: string, f?: Record<string, string>) => void
      wallMs: () => number
      /** One line in the thread; undefined: nothing posts (the line is audited unsent). */
      post: (thread: string, text: string, quiet: boolean) => Promise<PostOutcome> | undefined
    },
  ) {}

  /** Posts one notice; one the relay refused is tried again after its wait, up to WAKE_NOTICE_TRIES; `unknown` is never resent. */
  say(thread: string, action: string, text: string, quiet: boolean, tries = 1): void {
    const p = this.d.post(thread, text, quiet)
    if (!p) {
      this.d.audit('wake_notice', { thread, action, outcome: 'unsent' })
      return
    }
    const done = (outcome: PostOutcome) => this.posted({ thread, action, text, quiet, tries, at: 0 }, outcome)
    void p.then(done, () => done('failed'))
  }

  private posted(o: Owed, outcome: PostOutcome): void {
    this.d.audit('wake_notice', { thread: o.thread, action: o.action, outcome, tries: String(o.tries) })
    if (outcome !== 'failed' || o.tries >= WAKE_NOTICE_TRIES) return
    const wait = WAKE_NOTICE_BACKOFF_MS[o.tries - 1] ?? (WAKE_NOTICE_BACKOFF_MS.at(-1) as number)
    this.owed.push({ ...o, at: this.d.wallMs() + wait })
  }

  /** Every owed line whose wait is over, whichever thread is being looked after (one whose thread has left the list is still said). */
  retry(): void {
    const now = this.d.wallMs()
    const due = this.owed.filter((o) => o.at <= now)
    if (!due.length) return
    this.owed.splice(0, this.owed.length, ...this.owed.filter((o) => o.at > now))
    for (const o of due) this.say(o.thread, o.action, o.text, o.quiet, o.tries + 1)
  }
}
