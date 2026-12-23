// Main's side of the connect check (api-reach.ts, #1898): what the check needs from the host, and what a result does to the watch.
import { wallJump } from '../worker-lifecycle/index.ts'
import { REACH_WAKE_GRACE_S } from './api-reach.ts'
import { routeEnv } from './api-reach-settings.ts'
import type { MainDeps } from './main-deps.ts'
import type { MainStreamWatch } from './main-stream-watch.ts'

export class MainReach {
  /** Reads the settings' env blocks of the running launch (api-reach-settings.ts); set at each start. */
  env: (() => Record<string, string | undefined> | undefined) | undefined
  /** Claude's output arrived while only the connect check said unreachable: it is wrong on this machine, so no more checks in this process. */
  private off = false
  /** The wall clock against the monotonic one at the last look (wallJump). */
  private wallOffset: number | null = null
  /** Monotonic seconds until which a failed check says nothing: a wake was just seen. */
  private graceUntil = 0
  /**
   * One look at the clocks: true for a short while after a wake. Asleep, the wall clock runs on and the monotonic one stands still.
   * A wall clock set forward by hand looks the same and only delays a mark; one set back is not a wake.
   */
  private waking(d: Pick<MainDeps, 'now' | 'wallMs'>, watch: MainStreamWatch): boolean {
    const wall = d.wallMs()
    const now = d.now()
    const jump = wallJump(this.wallOffset, wall, now)
    this.wallOffset = jump.offset
    if (jump.jumpMs > 0) {
      this.graceUntil = now + REACH_WAKE_GRACE_S
      watch.woke(wall)
    }
    return now < this.graceUntil
  }
  /** Call after each message: when output just ended a mark only the check made, the check stops for good and one line says so. */
  noteOutput(watch: MainStreamWatch, audit: MainDeps['audit']) {
    if (!watch.probeWrong() || this.off) return
    this.off = true
    watch.resetProbe() // a connect still in flight is dropped
    audit('main_reach_probe_distrusted')
  }
  /**
   * A turn silent for a while: one connect to the API host, so an outage shows in seconds, not at the SDK's first error. `change`
   * runs when the watch's state changed (publish it); `current` says the watch is still the live one.
   */
  check(
    d: Pick<MainDeps, 'reachConnect' | 'now' | 'wallMs' | 'audit'>,
    watch: MainStreamWatch,
    turn: { outstanding: boolean; busy: () => boolean; env: Record<string, string> | null },
    current: () => MainStreamWatch,
    change: () => void,
  ) {
    this.waking(d, watch) // every tick, turn or none, so a sleep is seen when it ends and not at the next check
    if (!d.reachConnect || this.off) return
    const input = {
      outstanding: turn.outstanding,
      now: d.now(),
      env: routeEnv(turn.env, this.env),
      waking: () => this.waking(d, current()),
    }
    void watch
      .reachCheck(d.reachConnect, input, () => turn.busy() && !this.off, d.wallMs)
      .then((changed) => changed && watch === current() && change())
      .catch(() => d.audit('main_reach_check_failed'))
  }
}
