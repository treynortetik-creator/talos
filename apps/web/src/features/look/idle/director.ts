// When the idle scene plays and when it stops: a small state machine over an injected clock, so every race (an input just as the
// timer fires, a wake while the renderer is still being prepared, a cover that finds the page changed) is tested on a fake clock.
//
//   off        not allowed here (Plain, reduced motion, hidden page, a screen that is not Home or a thread)
//   waiting    counting: `delayMs` after the last owner input, the scene is asked for
//   preparing  the delay passed; the renderer is being made ready (cold: in short steps paced by owner input)
//   covered    the scene is up
//
// Only `input()` and `wake()` move the countdown: streaming, auto-scroll and reading never call them. The timer is checked lazily
// (it looks at the last input when it fires and waits out the rest), so a burst of keystrokes costs one number written each.

export const IDLE_DELAY_MS = 3 * 60_000

export type IdleState = 'off' | 'waiting' | 'preparing' | 'covered'

export interface Cover {
  end(): void
}

export interface DirectorDeps {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  delayMs: number
  /** Whether the scene may play at all right now. */
  allowed(): boolean
  /** Asked right before covering, after any preparation: something changed that the owner should see first (news, a dialog). */
  blocked(): boolean
  /** Makes the scene ready to cover, in short steps. Resolves false when it cannot (no 3D here). */
  prepare(): Promise<boolean>
  /** Puts the scene up. Null: it could not be (the page changed under it). */
  cover(): Cover | null
  onState?(s: IdleState): void
}

export class IdleDirector {
  private s: IdleState = 'off'
  private last = 0
  private timer: unknown = null
  private token = 0
  private cover_: Cover | null = null
  private dead = false

  constructor(private readonly d: DirectorDeps) {}

  get state(): IdleState {
    return this.s
  }

  /** The owner did something (a key, the pointer, a touch, a scroll by hand). Cheap while waiting. */
  input(): void {
    this.wake()
  }

  /**
   * Something that must show at once: the owner's input, a navigation, a dialog, news. Takes the scene down, abandons a
   * preparation, and starts a fresh countdown.
   */
  wake(): void {
    if (this.dead) return
    this.last = this.d.now()
    if (this.s === 'waiting') return // the timer finds the new time when it fires
    if (this.s === 'off') {
      this.sync()
      return
    }
    this.stopWork()
    this.begin()
  }

  /** Re-reads what is allowed: starts counting when the scene may play, stops everything when it may not. */
  sync(): void {
    if (this.dead) return
    if (!this.d.allowed()) {
      this.stopWork()
      this.set('off')
      return
    }
    if (this.s === 'off') {
      this.last = this.d.now()
      this.begin()
    }
  }

  dispose(): void {
    this.stopWork()
    this.dead = true
    this.set('off')
  }

  private begin(): void {
    if (!this.d.allowed()) {
      this.set('off')
      return
    }
    this.set('waiting')
    this.arm(this.d.delayMs)
  }

  private arm(ms: number): void {
    this.timer = this.d.setTimeout(() => this.fire(), ms)
  }

  private fire(): void {
    this.timer = null
    if (this.s !== 'waiting' || this.dead) return
    const since = this.d.now() - this.last
    if (since < this.d.delayMs) {
      this.arm(this.d.delayMs - since)
      return
    }
    if (!this.d.allowed()) {
      this.set('off')
      return
    }
    const mine = ++this.token
    this.set('preparing')
    this.d
      .prepare()
      .then(
        (ok) => ok,
        () => false,
      )
      .then((ok) => {
        if (mine !== this.token || this.s !== 'preparing' || this.dead) return // woken, or switched off, meanwhile
        if (!ok) {
          this.restart() // no 3D now: try again after another quiet spell
          return
        }
        // the page may have changed while the renderer was made ready (late loads, a dialog): look again before covering
        if (!this.d.allowed()) {
          this.set('off')
          return
        }
        if (this.d.blocked() || this.d.now() - this.last < this.d.delayMs) {
          this.restart()
          return
        }
        const c = this.d.cover()
        if (!c) {
          this.restart()
          return
        }
        this.cover_ = c
        this.set('covered')
      })
  }

  private restart(): void {
    this.last = this.d.now()
    this.begin()
  }

  private stopWork(): void {
    this.token++
    if (this.timer !== null) this.d.clearTimeout(this.timer)
    this.timer = null
    const c = this.cover_
    this.cover_ = null
    c?.end()
  }

  private set(s: IdleState): void {
    if (this.s === s) return
    this.s = s
    this.d.onState?.(s)
  }
}
