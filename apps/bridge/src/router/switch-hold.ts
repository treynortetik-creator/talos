// A thread that is changing runtime holds its messages: while the side that has the thread still ends its turn (the runner records
// `sdk_switching_until` in sdk-workers.json, worker-lifecycle/switch.ts SDK_HOLD_S), a routed message's claim deadline is not Main's
// to take. When the hold ends the new side needs time to start, so the message gets one more cold deadline from then; after that, or
// for a thread that was never held, the ordinary rule applies.
import { CLAIM_DEADLINE_COLD_MS } from '@talos-app/protocol'

/** How often a held route looks at the hold again. */
export const SWITCH_POLL_MS = 2_000

export type SwitchStep = { kind: 'wait'; ms: number } | { kind: 'grace'; ms: number } | { kind: 'fall' }

/**
 * What a route does at its deadline. `seen` is the router's memory per message (held, then graced); `until` is the hold's end in ms
 * (null: none), `now` the clock. A message in `seen` that is decided as `fall` is forgotten.
 */
export function switchStep(
  seen: Map<string, 'held' | 'graced'>,
  messageId: string,
  until: number | null,
  now: number,
): SwitchStep {
  if (until !== null && until > now) {
    seen.set(messageId, 'held')
    return { kind: 'wait', ms: Math.min(SWITCH_POLL_MS, until - now) }
  }
  if (seen.get(messageId) === 'held') {
    seen.set(messageId, 'graced')
    return { kind: 'grace', ms: CLAIM_DEADLINE_COLD_MS }
  }
  seen.delete(messageId)
  return { kind: 'fall' }
}
