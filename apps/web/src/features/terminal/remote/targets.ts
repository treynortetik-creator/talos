// What the remote terminal can open: Main, every thread whose own session is running, and every dedicated thread that runs on the SDK (it has
// no pane until the owner opens one; the bridge puts it on the CLI at idle for the view and takes it back after, sdk-thread/terminal-flip.ts).
import type { ThreadT, WorkersStatusT } from '@talos-app/protocol'
import { hasSdkSession } from '../../thread-sessions/store.ts'
import type { Target } from './TermCards.tsx'

export function terminalTargets(
  status: Pick<WorkersStatusT, 'threads'> | null | undefined,
  threads: readonly ThreadT[],
  mainName: string,
): Target[] {
  const live = new Set(
    (status?.threads ?? []).filter((t) => t.state === 'live' || t.state === 'busy').map((t) => t.thread_id),
  )
  return [
    { id: 'main', name: mainName },
    ...threads.filter((t) => live.has(t.id) || hasSdkSession(t, status)).map((t) => ({ id: t.id, name: t.name })),
  ]
}
