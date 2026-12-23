// Main is idle, but a command it moved to the background (#1660) still runs: the bridge then says busy under a turn id of its own form
// (`moved:` and the epoch, protocol session-sdk-main.ts). The working line and Stop show as for a turn; this tells the line what to say.
import { isMovedTurnId } from '@talos-app/protocol'
import { useStore } from 'zustand'
import { useSessionController } from './store.ts'

/** What the working line says while only a moved command runs (the one place for these words). */
export const STILL_WORKING_TEXT = 'Still working on it'

export function useMovedTurn(): boolean {
  const ctl = useSessionController()
  return useStore(ctl.store, (s) => s.phase === 'live' && s.state?.busy === true && isMovedTurnId(s.state.turn_id))
}
