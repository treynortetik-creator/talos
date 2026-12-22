// The owner's restart tap while the agent's bridge is down (packages/protocol/src/helper-restart.ts). One tap at a time, in memory:
// a relay restart loses it and the owner taps again, which is safer than a stored one that a Mac picks up hours later.
import {
  HELPER_FRESH_MS,
  HELPER_RESTART_GAP_MS,
  HELPER_TAP_HOLD_MS,
  HELPER_TAP_SETTLE_MS,
  type HelperRestartOutcomeT,
} from '@talos-app/protocol'
import type { Clock } from '../services.ts'
import type { Hub } from './hub.ts'
import type { Store } from './store.ts'

type Tap = {
  raw: Record<string, unknown>
  controlId: string
  /** `held`: nobody has it. `fetched`: the helper does. `running`: it restarted the agent; the next tap waits for the gap. */
  state: 'held' | 'fetched' | 'running'
  until: number
  /** The device that tapped may still ask: read again when the helper fetches, so a revoke in between counts. */
  allowed: () => boolean
}

export class HelperRestart {
  private seenAt: number | null = null
  private tap: Tap | null = null
  private timer: unknown = null

  constructor(
    private readonly clock: Clock,
    private readonly hub: Pick<Hub, 'bridgeOnline' | 'dropBridgeFrames'>,
    private readonly store: Pick<Store, 'db' | 'outboxAll'>,
    private readonly changed: () => void,
  ) {}

  /** A helper asked lately, so the Mac is on and a tap can reach it. */
  listening(): boolean {
    return this.seenAt !== null && this.clock.now() - this.seenAt < HELPER_FRESH_MS
  }

  /** Its part of `presence` while the bridge is down. */
  presence(): { restart_helper?: true } {
    return this.listening() ? { restart_helper: true } : {}
  }

  private current(): Tap | null {
    if (this.tap && this.tap.until <= this.clock.now()) this.tap = null
    return this.tap
  }

  /** A tap is waiting, being acted on, or restarted the agent just now. */
  busy(): boolean {
    return this.current() !== null
  }

  /**
   * The restarts still queued for the bridge (tapped while a hung one looked connected) go when the helper takes over: the returning
   * bridge would otherwise restart the agent once more for each. Called when a tap is held, when the helper gets it (its answer may never
   * come), and when it restarted: a bridge that came and went in between may have left another. A queued stop or start stays.
   */
  private dropQueued(): void {
    this.store.db.transaction(() => {
      const ids = this.store
        .outboxAll()
        .filter(({ frame }) => frame.type === 'agent.recover' && frame.action === 'restart')
        .map(({ frame }) => frame.id)
      if (ids.length > 0) this.hub.dropBridgeFrames(ids, 'agent.recover')
    })()
  }

  hold(raw: Record<string, unknown>, controlId: string, allowed: () => boolean): void {
    this.dropQueued()
    this.tap = { raw, controlId, state: 'held', until: this.clock.now() + HELPER_TAP_HOLD_MS, allowed }
  }

  /** The helper asks: the held tap, once. Dropped when the agent came back meanwhile or the device may no longer ask. */
  fetch(): Record<string, unknown> | null {
    const was = this.listening()
    this.seenAt = this.clock.now()
    this.arm(HELPER_FRESH_MS)
    if (!was && !this.hub.bridgeOnline()) this.changed()
    const tap = this.current()
    if (tap?.state !== 'held') return null
    if (this.hub.bridgeOnline() || !tap.allowed()) {
      this.tap = null
      return null
    }
    this.dropQueued()
    tap.state = 'fetched'
    tap.until = this.clock.now() + HELPER_TAP_SETTLE_MS
    return tap.raw
  }

  /** What came of the fetched tap. False when there is none by that id (never fetched, already answered, or too late). */
  settle(controlId: string, outcome: HelperRestartOutcomeT): boolean {
    const tap = this.current()
    if (tap?.state !== 'fetched' || tap.controlId !== controlId) return false
    if (outcome === 'restarting') {
      this.dropQueued()
      tap.state = 'running'
      tap.until = this.clock.now() + HELPER_RESTART_GAP_MS
    } else this.tap = null
    return true
  }

  stop(): void {
    if (this.timer) this.clock.clearTimeout(this.timer)
    this.timer = null
  }

  /** Tells the apps when the helper goes quiet, so the button does not outlive it. */
  private arm(ms: number): void {
    this.stop()
    this.timer = this.clock.setTimeout(() => {
      this.timer = null
      if (this.listening()) return this.arm(HELPER_FRESH_MS)
      if (!this.hub.bridgeOnline()) this.changed()
    }, ms)
  }
}

/** A frame as this socket gets it: one that is not paired is never told whether the Mac can be asked to restart. */
export function textFor(a: { limited: boolean }, text: string): string {
  if (!a.limited || !text.includes('"restart_helper"')) return text
  const { restart_helper: _own, ...frame } = JSON.parse(text) as Record<string, unknown>
  const { restart_helper: _ready, ...presence } = (frame.presence ?? {}) as Record<string, unknown>
  return JSON.stringify(frame.presence ? { ...frame, presence } : frame)
}
