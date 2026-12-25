// A dedicated query's current process identity, checked against each supervisor registry separately.
import { supervisorFresh, WorkerEntry } from '@talos-app/protocol'
import { ppidViaPs } from '../permission/always-tools.ts'
import { processGroup, processStartTime, sameStart } from '../proc-identity.ts'
import { lockHolder as liveLockHolder } from '../supervisor/lock.ts'
import { readSupervisorWorkers } from '../worker/files.ts'
import { readSdkWorkersRaw } from './store.ts'

/**
 * `lockHolder` is the pid of a live supervisor.lock holder (the Mac helper): it stands for the supervisor, so the
 * worker's parent is checked against it and a stale workers.json (the app's pid, no fresh heartbeat) does not refuse. Without it
 * workers.json's fresh supervisor pid is the only one.
 */
export function liveSdkWorker(home: string, thread: string, now: number, lockHolder?: number) {
  const panes = readSupervisorWorkers(home)
  if (panes?.unavailable.includes(thread)) return { refusal: 'worker_unavailable' } as const
  if (lockHolder === undefined && (!panes || !supervisorFresh(panes, now)))
    return { refusal: 'worker_unavailable' } as const
  if ((panes?.threads[thread]?.pane_pid ?? 0) > 0) return { refusal: 'not_owner' } as const
  const raw = readSdkWorkersRaw(home).threads?.[thread]
  const parsed = WorkerEntry.safeParse(raw)
  if (!parsed.success || raw?.runtime !== 'sdk' || typeof raw.pane_start !== 'string')
    return { refusal: 'not_owner' } as const
  const { pane_pid: pid, state } = parsed.data
  const supervisor = lockHolder ?? panes?.supervisor.pid ?? 0
  if (
    supervisor <= 1 ||
    pid <= 1 ||
    // a warmed session reads as it did before it (parked), and is as much this thread's as any other
    !(raw.sdk_warm === true || ['starting', 'live', 'busy'].includes(state)) ||
    ppidViaPs(pid) !== supervisor ||
    processGroup(pid) !== pid ||
    !sameStart(raw.pane_start, processStartTime(pid))
  )
    return { refusal: 'not_owner' } as const
  return { supervisor, entry: parsed.data, raw } as const
}

/**
 * The same proof for a caller that is not the supervisor itself (the agent's own child, or its bridge), so no peer says who the parent
 * should be: the live supervisor.lock holder (the Mac helper, while workers.json names the app), else workers.json's fresh supervisor.
 */
export function hostedSdkWorker(home: string, thread: string, now: number) {
  const holder = liveLockHolder(home)?.pid
  const held = holder === undefined ? undefined : liveSdkWorker(home, thread, now, holder)
  return held?.entry ? held : liveSdkWorker(home, thread, now)
}
