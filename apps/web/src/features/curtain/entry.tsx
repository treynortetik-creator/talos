// Where "Behind the curtain" opens from: only an SDK thread has a trace, and only a bridge that pages it (`thread-trace-page/1`) can fill
// the sheet. The desktop thread menu and the phone's agent drawer both use `useCurtainAvailable`.
import { useTalos } from '../../lib/client.ts'
import { hasSdkSession, useWorkersStatus } from '../thread-sessions/store.ts'
import { useCurtainListed } from './useCurtain.ts'

export const useCurtainAvailable = (threadId: string): boolean => {
  const listed = useCurtainListed()
  const status = useWorkersStatus()
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  return listed && hasSdkSession(thread, status)
}
