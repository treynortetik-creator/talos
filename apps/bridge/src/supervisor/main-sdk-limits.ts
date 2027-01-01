// Main's SDK host limits and its end-reason type, kept beside main-sdk.ts (moved out to hold that file under the size cap).
import type { MainStopReason } from '@talos-app/protocol'
import { MAIN_ERROR_LINE, type UsageLimitHit, wakesFor } from '../router/stop-reason-words.ts'
import type { SdkMessage } from '../sdk-thread/port.ts'
import { retrySignal } from '../sdk-thread/request-watch.ts'
import { keepMainReset, mainResetKept } from '../wake-me/limit-reset.ts'
import type { MainStateExtras } from './main-state.ts'

/** How often the cut-turn marker is written again while a turn streams (well inside the five-minute continuation window). */ export const MARKER_REFRESH_MS = 60_000
/** Main's start may resume a very long conversation: the CLI took ~6 min to load the owner's on 12/06, so the threads' 60 s bound would end every start. */
export const MAIN_INIT_MS = 15 * 60_000

export type EndReason = MainStopReason | 'model_changed'

/** A reply or result that says Claude refused the sign-in. A subagent uses the same sign-in, so its refusal is Main's too. */
export function signInRefused(
  m: SdkMessage & { error?: unknown; is_error?: unknown; api_error_status?: unknown },
): boolean {
  if (m.type === 'assistant') return m.error === 'authentication_failed'
  return m.type === 'result' && m.is_error === true && m.api_error_status === 401
}

/** Claude answered Main itself: not a subagent, not the CLI's own notice, not a reply that only carries an error. */
const answersMain = (m: SdkMessage): boolean =>
  m.type !== 'result' && m.parent_tool_use_id == null && !(m as { error?: unknown }).error && retrySignal(m) === 'clear'

/**
 * What a running SDK Main waits on the owner for (#2165), until Claude answers Main again or a new child starts:
 * - the plan's usage limit, from the result whose line told the owner so; it also ends when the reset passes.
 * - the sign-in, from the reply Claude refused, whatever line the owner was told; it also ends at a usage limit, which Claude only
 *   says to an account it knows.
 * A typed command's local reply, an interrupt or another error says nothing about either. Each call says whether what is published changes.
 */
export class MainOwnWaits {
  private limit: { resets_at?: string } | undefined
  private saidAt = 0 // when the owner was last told of `limit`
  private signIn = false
  private home: string | undefined // where the reset is kept for the bridge's wake (wake-me/limit-reset.ts)
  private kept = false

  /** A new child: nothing waits any more; a reset written down before stays until a turn runs again. */
  begin(home: string): void {
    this.home = home
    this.kept = true
    this.clear()
  }
  /** Every message of the child, before `ended` for a result. */
  message(msg: SdkMessage): boolean {
    if (signInRefused(msg)) return this.setSignIn(true)
    const stopped =
      msg.type === 'result' && String((msg as { terminal_reason?: string }).terminal_reason).startsWith('aborted_')
    if (this.kept && this.home && (stopped || answersMain(msg))) {
      this.kept = false
      keepMainReset(this.home, undefined)
    }
    return answersMain(msg) && this.clear()
  }
  /**
   * Before `ended`: the owner has been told of this very limit, and has not written since, so `line` says nothing new (a turn that Talos or
   * a job started ran into it again). His own message always gets its answer.
   */
  saidAlready(
    line: string | undefined,
    limit: { hit?: UsageLimitHit; nowMs: number; zone?: string },
    ownerSince: (ms: number) => boolean,
  ): boolean {
    if (line === undefined || line !== MAIN_ERROR_LINE.usage(limit.hit, limit.nowMs, limit.zone)) return false
    const at = new Date((limit.hit?.resetsAt ?? Number.NaN) * 1000)
    const resets = Number.isFinite(at.getTime()) ? at.toISOString() : undefined
    if (this.limit && this.limit.resets_at === resets && !ownerSince(this.saidAt)) return true
    this.saidAt = limit.nowMs
    return false
  }
  /** The turn's result: `line` is what the owner is told (mainResultLine), from the same `limit`. */
  ended(line: string | undefined, limit: { hit?: UsageLimitHit; nowMs: number; zone?: string }): boolean {
    if (line === undefined || line !== MAIN_ERROR_LINE.usage(limit.hit, limit.nowMs, limit.zone)) return false
    const at = new Date((limit.hit?.resetsAt ?? Number.NaN) * 1000)
    const before = this.limit
    this.limit = Number.isFinite(at.getTime()) ? { resets_at: at.toISOString() } : {}
    if (this.home) keepMainReset(this.home, wakesFor(at.getTime(), limit.nowMs) ? this.limit.resets_at : undefined)
    this.kept = true
    return this.setSignIn(false) || !before || before.resets_at !== this.limit.resets_at
  }
  /**
   * The last thing known is that Claude does not answer Main: the plan's limit is reached, or it is signed out. A new child clears what is
   * known here, so what outlives a restart counts too: the kept reset, and `signInNeeded` (main-sign-in-need.ts).
   */
  waiting(signInNeeded = false): boolean {
    return signInNeeded || this.limit !== undefined || this.signIn || (!!this.home && mainResetKept(this.home))
  }
  passed(nowMs: number): boolean {
    if (this.limit?.resets_at === undefined || Date.parse(this.limit.resets_at) > nowMs) return false
    this.limit = undefined
    return true
  }
  clear(): boolean {
    const had = this.limit !== undefined
    this.limit = undefined
    return this.setSignIn(false) || had
  }
  /** Only a running Main waits: a stopped or restarting one has its own words. */
  extras(running: boolean): Pick<MainStateExtras, 'sdkLimit' | 'sdkSignIn'> {
    if (!running) return {}
    return { ...(this.limit ? { sdkLimit: this.limit } : {}), ...(this.signIn ? { sdkSignIn: true } : {}) }
  }
  private setSignIn(on: boolean): boolean {
    const changed = this.signIn !== on
    this.signIn = on
    return changed
  }
}
