// The first key typed into a sleeping thread tells the Mac to start its session, so it is up when the message comes
// (`thread.warm`). On a key and not on opening: most openings are to read. Once per opening; the Mac has its own limits.
import { THREAD_WARM_FEATURE } from '@talos-app/protocol'
import { useRef } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useBridgeWarm, useWorkersStatus } from './store.ts'

export function useWarmThread(threadId: string): (typed: string) => void {
  const client = useTalosClient()
  const mac = useBridgeWarm()
  const relay = useTalos((s) => s.relayFeatures.includes(THREAD_WARM_FEATURE))
  const worker = useWorkersStatus()?.threads.find((t) => t.thread_id === threadId)
  const sent = useRef<string | null>(null)
  if (worker?.state !== 'parked') sent.current = null // it woke: the next time it sleeps it is warmed again
  return (typed) => {
    if (typed === '' || sent.current === threadId) return
    if (!relay || mac !== 'on' || worker?.runtime !== 'sdk' || worker.state !== 'parked') return
    sent.current = threadId
    client.warmThread?.(threadId)
  }
}
