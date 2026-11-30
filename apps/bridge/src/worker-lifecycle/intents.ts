// One intent of the owner's (interface.ts submit) carried out on the manager's own queue, with why a start was refused outright.
import type { StartRefusal, WorkerIntent } from './interface.ts'
import type { WorkerManager } from './workers.ts'

/** Why a start from the state this thread is in now would be refused outright (null: it goes on, or there is nothing to start). */
function startRefusal(m: WorkerManager, threadId: string): StartRefusal | null {
  const s = m.state(threadId)
  if (s !== 'off' && s !== 'parked' && s !== 'failed') return null
  if (m.frozen) return 'unreadable_workers_file'
  if (m.adoptPending?.has(threadId)) return 'adopting'
  if (!m.haveList) return 'no_thread_list'
  if (!m.known.some((x) => x.id === threadId)) return 'not_dedicated'
  return null
}

/** Resolves to why a start was refused outright (null: carried out, or a no-op); the audit lines are those of the manager's own. */
export async function intend(m: WorkerManager, threadId: string, intent: WorkerIntent): Promise<StartRefusal | null> {
  let refusal: StartRefusal | null = null
  await m.serial(async () => {
    switch (intent.kind) {
      case 'park':
        return m.beginEnd(threadId, 'parked', intent.why)
      case 'stop':
        return m.beginEnd(threadId, 'off', 'owner')
      case 'start':
        refusal = startRefusal(m, threadId)
        return m.startNow(threadId, { fresh: intent.fresh })
      case 'restart':
        refusal = startRefusal(m, threadId)
        return m.restartNow(threadId, { fresh: intent.fresh })
    }
  })
  return refusal
}
