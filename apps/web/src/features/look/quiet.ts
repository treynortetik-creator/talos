// When the page is quiet enough to build the 3D stage: nobody has scrolled, touched, clicked or typed, and no reply has grown in a
// thread's timeline, for `quietMs`; and then in an idle slot. The stage's build is split into slices (stage.ts), and each slice
// waits for this, so a build that has begun stops between slices while the owner reads or a reply streams, and goes on after.
//
// The listeners are on only while someone is waiting. Passive, capture phase, so no page handler can hide an event from them.

export const QUIET_MS = 1000
const INPUT = ['scroll', 'wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown'] as const
/** A reply growing, a new message: mutations inside a thread's timeline count as activity. */
const TIMELINE = '[data-testid="timeline"]'

export interface QuietDeps {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (h: unknown) => void
  /** runs `fn` in an idle slot; returns a cancel */
  idle: (fn: () => void) => () => void
  doc: Document | null
}

/** Browser specs set this before the page loads (addInitScript), to prove the order of events independently of machine speed. */
const quietMsNow = (): number => {
  if (import.meta.env.VITE_FAKE !== '1') return QUIET_MS
  const v = (globalThis as Record<string, unknown>).__talosLookQuietMs
  return typeof v === 'number' && v > 0 ? v : QUIET_MS
}

export class QuietWatch {
  private last: number
  private waiters = 0
  private off: (() => void) | null = null
  constructor(private readonly d: QuietDeps) {
    this.last = d.now()
  }

  /** Something the owner did, or a reply growing, just now. */
  touch(): void {
    this.last = this.d.now()
  }

  /**
   * Keeps the listeners on until the returned release is called: a build that waits before each of its slices holds them for its
   * whole run, so one quiet spell covers every slice after it, until the owner does something.
   */
  hold(): () => void {
    this.listen()
    let held = true
    return () => {
      if (!held) return
      held = false
      this.unlisten()
    }
  }

  /** How many hold or wait on the listeners now (0: none are on; for tests). */
  listening(): number {
    return this.waiters
  }

  /** When the last activity was seen (for tests). */
  lastActivity(): number {
    return this.last
  }

  /**
   * Resolves in an idle slot once nothing has happened for `quietMs`. Rejects with `signal.reason` when aborted.
   * Activity during the idle wait starts the count again.
   */
  wait(signal?: AbortSignal, quietMs = quietMsNow()): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
      this.listen()
      let timer: unknown = null
      let cancelIdle: (() => void) | null = null
      const done = (err?: unknown) => {
        if (timer !== null) this.d.clearTimeout(timer)
        cancelIdle?.()
        signal?.removeEventListener('abort', onAbort)
        this.unlisten()
        if (err !== undefined) reject(err)
        else resolve()
      }
      const onAbort = () => done(signal?.reason ?? new Error('aborted'))
      signal?.addEventListener('abort', onAbort)
      const check = () => {
        timer = null
        const since = this.d.now() - this.last
        if (since < quietMs) {
          timer = this.d.setTimeout(check, quietMs - since)
          return
        }
        const seen = this.last
        cancelIdle = this.d.idle(() => {
          cancelIdle = null
          if (this.last !== seen)
            check() // the owner came back while the slot was waited for
          else done()
        })
      }
      check()
    })
  }

  private listen() {
    if (this.waiters++ > 0) return
    // what happened while nobody listened is unknown: the count starts now, so there is always a full quiet spell first
    this.touch()
    if (!this.d.doc) return
    const doc = this.d.doc
    const on = () => this.touch()
    for (const t of INPUT) doc.addEventListener(t, on, { capture: true, passive: true })
    let mo: MutationObserver | null = null
    if (typeof MutationObserver !== 'undefined' && doc.body) {
      mo = new MutationObserver((records) => {
        if (this.d.now() - this.last < 50) return // just seen: no need to look through a busy page's records again
        for (const r of records) {
          const el = r.target instanceof Element ? r.target : r.target.parentElement
          if (el?.closest(TIMELINE)) return this.touch()
        }
      })
      mo.observe(doc.body, { childList: true, characterData: true, subtree: true })
    }
    this.off = () => {
      for (const t of INPUT) doc.removeEventListener(t, on, { capture: true })
      mo?.disconnect()
    }
  }

  private unlisten() {
    if (--this.waiters > 0) return
    this.off?.()
    this.off = null
  }
}
