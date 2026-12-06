// A dedicated query's current process identity, checked against each supervisor registry separately.
import { supervisorFresh, WorkerEntry } from '@talos-app/protocol'
import { ppidViaPs } from '../permission/always-tools.ts'
import { processGroup, processStartTime } from '../proc-identity.ts'
import { readSupervisorWorkers } from '../worker/files.ts'
import { readSdkWorkersRaw } from './store.ts'

export function liveSdkWorker(home: string, thread: string, now: number) {
  const panes = readSupervisorWorkers(home)
  if (!panes || panes.unavailable.includes(thread) || !supervisorFresh(panes, now))
    return { refusal: 'worker_unavailable' } as const
  if ((panes.threads[thread]?.pane_pid ?? 0) > 0) return { refusal: 'not_owner' } as const
  const raw = readSdkWorkersRaw(home).threads?.[thread]
  const parsed = WorkerEntry.safeParse(raw)
  if (!parsed.success || raw?.runtime !== 'sdk' || typeof raw.pane_start !== 'string')
    return { refusal: 'not_owner' } as const
  const { pane_pid: pid, state } = parsed.data
  const supervisor = panes.supervisor.pid
  if (
    supervisor <= 1 ||
    pid <= 1 ||
    !['starting', 'live', 'busy'].includes(state) ||
    ppidViaPs(pid) !== supervisor ||
    processGroup(pid) !== pid ||
    processStartTime(pid) !== raw.pane_start
  )
    return { refusal: 'not_owner' } as const
  return { supervisor, entry: parsed.data, raw } as const
}
