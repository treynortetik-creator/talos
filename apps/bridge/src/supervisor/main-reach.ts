// Main's side of the connect check (api-reach.ts, #1898): what the check needs from the host, and what a result does to the watch.
import { routeEnv } from './api-reach-settings.ts'
import type { MainDeps } from './main-deps.ts'
import type { MainStreamWatch } from './main-stream-watch.ts'

export class MainReach {
  /** Reads the settings' env blocks of the running launch (api-reach-settings.ts); set at each start. */
  env: (() => Record<string, string | undefined> | undefined) | undefined
  /** Claude's output arrived while only the connect check said unreachable: it is wrong on this machine, so no more checks in this process. */
  private off = false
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
    if (!d.reachConnect || this.off) return
    const input = { outstanding: turn.outstanding, now: d.now(), env: routeEnv(turn.env, this.env) }
    void watch
      .reachCheck(d.reachConnect, input, () => turn.busy() && !this.off, d.wallMs)
      .then((changed) => changed && watch === current() && change())
      .catch(() => d.audit('main_reach_check_failed'))
  }
}
