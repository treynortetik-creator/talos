// Which trace "Behind the curtain" reads (the thread menu on a computer, the thread's page on a phone): a dedicated SDK thread's own, and
// Main's ('main') in every thread Main answers, while the bridge lists `main-trace/1`. Both need a bridge and relay that page the trace
// (`thread-trace-page/1`). A sub-thread that its parent's session answers opens the parent's. A thread whose own session keeps no trace has none to show: Main's says nothing about it.
import { leadThreadFor, MAIN_TRACE_FEATURE } from '@talos-app/protocol'
import { useTalos } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { hasSdkSession, useWorkersStatus } from '../thread-sessions/store.ts'
import { useCurtainListed } from './useCurtain.ts'

export const CURTAIN_TITLE = 'Behind the curtain'
/** The line under the title where it is opened from. */
export const CURTAIN_LINE = 'What your agent is doing, step by step'
/** The trace id of Main's own session (the bridge's `thread_id: 'main'`): it holds all of Main's turns, in whichever thread. */
export const MAIN_TRACE_ID = 'main'

/** The id to read the trace under for this thread, or undefined when it has none. */
export const useTraceId = (threadId: string): string | undefined => {
  const listed = useCurtainListed()
  const status = useWorkersStatus()
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  const leadId = useTalos((s) => (s.config ? leadThreadFor(s.config, threadId) : undefined))
  const lead = useTalos((s) => s.threads.find((t) => t.id === leadId))
  const mainTrace = useFeature(MAIN_TRACE_FEATURE) === 'on'
  if (!listed || !thread || thread.archived) return undefined
  if (hasSdkSession(thread, status)) return threadId
  if (leadId !== undefined && leadId !== threadId) return hasSdkSession(lead, status) ? leadId : undefined
  return mainTrace && thread.session !== 'dedicated' ? MAIN_TRACE_ID : undefined
}
