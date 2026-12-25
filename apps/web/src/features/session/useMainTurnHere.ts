// Does Main's running turn belong to THIS thread? Main's `busy` is global: it says a turn runs, not whose. The SDK bridge says which
// thread the turn answers (`turn_thread_id`). SDK Main without one (a card, schedule or hook wake, files-only before the bridge named
// them, a turn that has not read its inbox yet, or a bridge that predates the field) is in NO thread: failing closed beats stopping
// the wrong conversation. A tmux Main never names one, so there the turn is taken to be the newest owner message across the threads
// Main answers, so exactly one thread claims it. (The session panel's Stop does not depend on this.)
import { isSpokenFollowUp, leadThreadFor } from '@talos-app/protocol'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { useSessionController } from './store.ts'
import { useModBusy } from './useModBusy.ts'

export const useMainTurnHere = (threadId: string): boolean => useMainTurnThread() === threadId

/** The thread Main's running turn belongs to; undefined when none runs, or nobody says whose it is. */
export function useMainTurnThread(): string | undefined {
  const ctl = useSessionController()
  const modBusy = useModBusy()
  const sdkBusy = useStore(ctl.store, (s) => s.phase === 'live' && s.state?.scope === 'main' && s.state.busy === true)
  // the SDK host's turn is in the state whenever it says scope main, hooks source or a live mod's merged one (withSdkMainTurn)
  const sdkMain = useStore(ctl.store, (s) => s.state?.scope === 'main')
  const turnThread = useStore(ctl.store, (s) => s.state?.turn_thread_id)
  const newest = useTalos((s) => {
    // the newest owner message across Main's threads, answered or not: the turn is this thread's only when that message is
    // still the thread's last row (an old unanswered note elsewhere never claims a turn a newer, answered message started)
    let best: { thread: string; at: string; last: boolean } | undefined
    for (const [id, rows] of Object.entries(s.messages)) {
      if (s.config && leadThreadFor(s.config, id) !== undefined) continue // a thread with its own session is not Main's
      // the sound of an earlier reply comes after its words, and is no answer to what was written since
      const lastRow = rows.findLast((r) => !isSpokenFollowUp(r))
      let own: (typeof rows)[number] | undefined
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i]?.author === 'owner') {
          own = rows[i]
          break
        }
      }
      if (!own) continue
      if (!best || own.created_at > best.at) best = { thread: id, at: own.created_at, last: lastRow === own }
    }
    return best?.last ? best.thread : undefined
  })
  if (!modBusy && !sdkBusy) return undefined
  if (turnThread !== undefined) return turnThread
  return sdkMain ? undefined : newest
}
