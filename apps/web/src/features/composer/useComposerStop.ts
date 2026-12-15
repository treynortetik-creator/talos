// Stop in the message box (#1544): while the session answering this thread works, Send turns into Stop and Esc stops.
// It reuses the session store's stopTurn, so a thread with its own session still stops that worker's turn, never Main's.
// Stop is offered only when the stop would be sent: the same facts the store checks (the stop capability, a running turn
// and its id), a live session, and a connection.
import { leadThreadFor } from '@talos-app/protocol'
import { useStore } from 'zustand'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useSessionController } from '../session/store.ts'
import { useMainTurnHere } from '../session/useMainTurnHere.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { offerStopError, offerStopped } from '../threads/StoppedStrip.tsx'

export type ComposerStop = {
  /** A stop would be sent now. */
  can: boolean
  /** A stop request is in flight. */
  busy: boolean
  /** `focus`: the keyboard was on the Stop button, which goes with the turn. */
  stop: (focus?: boolean) => void
}

export function useComposerStop(threadId: string): ComposerStop {
  const client = useTalosClient()
  const ctl = useSessionController()
  const blocked = useWriteBlock() !== null
  const lead = useTalos((s) => (s.config ? leadThreadFor(s.config, threadId) : undefined))
  const busy = useStore(ctl.store, (s) => Object.keys(s.pending).length > 0)
  // Main's `busy` is global: a thread on Main's session only offers Stop while Main is working on THIS thread
  const here = useMainTurnHere(threadId)
  const running = useStore(ctl.store, (s) => {
    // a thread with its own session is judged by that worker's state alone; Main's turn says nothing about it
    const st = lead ? s.threadStates[lead] : s.state
    const live = lead ? true : s.phase === 'live'
    return live && st?.capabilities.includes('stop') === true && st.busy === true && Boolean(st.turn_id)
  })
  const can = running && !blocked && (lead !== undefined || here)
  const stop = (focus = false) => {
    if (!can || busy) return
    void ctl.stopTurn(threadId).then((o) => {
      if (o.kind === 'ok') offerStopped(client, threadId, { focus })
      else if (o.kind === 'error') offerStopError(threadId, o.text, { focus })
    })
  }
  return { can, busy, stop }
}
