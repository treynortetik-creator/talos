// Where the trace shows. "Behind the curtain" (the thread menu and the phone's agent drawer) reads `useTraceId`: a dedicated SDK thread's
// own trace, or Main's ('main') in General while the bridge lists `main-trace/1`. The "Chat / Raw feed" switch and the raw feed body
// stay on `useCurtainAvailable`: dedicated SDK threads only. Both need a bridge and relay that page the trace (`thread-trace-page/1`).
import { MAIN_TRACE_FEATURE } from '@talos-app/protocol'
import { useTalos } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { hasSdkSession, useWorkersStatus } from '../thread-sessions/store.ts'
import { MAIN_TRACE_ID } from './CurtainSheet.tsx'
import { useCurtainListed } from './useCurtain.ts'

/** The id to read the trace under for this thread, or undefined when it has none. */
export const useTraceId = (threadId: string): string | undefined => {
  const listed = useCurtainListed()
  const status = useWorkersStatus()
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  const isDefault = useTalos((s) => s.config?.default_thread === threadId)
  const mainTrace = useFeature(MAIN_TRACE_FEATURE) === 'on'
  if (!listed) return undefined
  if (hasSdkSession(thread, status)) return threadId
  return isDefault && mainTrace && thread && !thread.archived ? MAIN_TRACE_ID : undefined
}

/** Whether the thread has the Chat / Raw feed switch: a dedicated SDK thread on a bridge and relay that page the trace (never General's Main). */
export const useCurtainAvailable = (threadId: string): boolean => {
  const listed = useCurtainListed()
  const status = useWorkersStatus()
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  return listed && hasSdkSession(thread, status)
}
