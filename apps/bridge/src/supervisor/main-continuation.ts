// Ported from t3code apps/server/src/orchestration-v2/RestartContinuation.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import { STAMP_FUTURE_SLACK_MS } from '../main-wake.ts'

export const CONTINUE_PROMPT =
  'Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.'
const MAX_CONTINUATION_CHAIN = 3
const CONTINUATION_LOOP_WINDOW_S = 5 * 60
/** A cut-turn marker older than the window is not acted on: Main has been away too long for "continue" to mean anything. */
export function cutMarkerFresh(at: unknown, nowMs: number) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return false
  const age = nowMs - at
  return age >= -STAMP_FUTURE_SLACK_MS && age < CONTINUATION_LOOP_WINDOW_S * 1000
}

export class MainContinuation {
  private times: number[] = []
  snapshot() {
    return [...this.times]
  }
  /** Adds the marker's times to the ones this process knows: a marker a full disk left old must not lift the limit. */
  restore(times: unknown) {
    if (Array.isArray(times)) {
      const kept = times.filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
      this.times = [...new Set([...this.times, ...kept])].sort((a, b) => a - b).slice(-MAX_CONTINUATION_CHAIN)
    }
  }
  decide(now: number, pending: boolean) {
    this.times = this.times.filter((t) => now - t < CONTINUATION_LOOP_WINDOW_S)
    if (pending) return { refusal: 'waiting for an owner response' } as const
    if (this.times.length >= MAX_CONTINUATION_CHAIN) return { refusal: 'three continuations in five minutes' } as const
    return { count: this.times.push(now) } as const
  }
}
