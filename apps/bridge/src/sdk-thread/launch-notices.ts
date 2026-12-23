// What a start's plan has to tell the owner (a server left out, the extra lock's line, the folder settings not loaded), said in the thread
// by the pane engine's own notices: the same words, records (workers/<id>/notice.json) and repeat window, whichever runtime starts it.
import { closeNoticeRecords, type LaunchTold, newNoticeRuntime, WorkerNotices } from '../worker-lifecycle/index.ts'
import type { SdkThreadPort } from './port.ts'

/** Called by a try: the lock's line once its plan is made, the others once its child is. A notice that cannot be said is audited and never stops the start. */
export function sayLaunchNotices(p: SdkThreadPort, thread: string, plan: LaunchTold): void {
  const home = p.homePaths.home
  const attach = `talos-app supervise attach ${thread}`
  const restart = `talos-app supervise restart-thread ${thread}`
  try {
    // as at a pane's new start: a line of an earlier start is over, so only the repeat window holds the next one back
    closeNoticeRecords(home, thread)
    new WorkerNotices({
      home,
      post: (id, text) => p.post(id, text),
      threadName: (id) => p.threads()?.find((t) => t.id === id)?.name ?? id,
      where: () => ({ attach, restart, machine: 'this computer' }),
      now: () => p.clock.now() / 1000,
      wallS: () => p.clock.now() / 1000,
      audit: (e, f) => p.audit(e, f),
    }).launched(thread, newNoticeRuntime(), plan)
  } catch (e) {
    p.audit('worker_notice_failed', { thread, kind: 'launch', error: String((e as Error)?.message ?? e).slice(0, 200) })
  }
}
