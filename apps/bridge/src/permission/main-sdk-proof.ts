// Is this bridge the one of Main running on the SDK, and is the Claude Code it sits under really the child of the supervisor that workers.json
// records? Used by the hook note (main-hook-note.ts) and by the hub's proof for Main's SDK asks (hub/server.ts). A pane Main proves itself by
// its pane; this is the twin for the SDK child, which has no pane. Nothing here trusts a number a caller wrote: the supervisor's pid comes from
// workers.json while its heartbeat is fresh or from a supervisor.lock whose holder is alive, and each link of the ancestry is read from the system again.
import { supervisorFresh } from '@talos-app/protocol'
import { processStartTime, sameStart } from '../proc-identity.ts'
import { readMainLive } from '../sdk-thread/main-ask-proof.ts'
import { lockHolder } from '../supervisor/lock.ts'
import { readSupervisorWorkers } from '../worker/files.ts'

/** The supervisor's pid from workers.json, only while its heartbeat is fresh; undefined otherwise. */
export function recordedSupervisor(home: string, now: number): number | undefined {
  const file = readSupervisorWorkers(home)
  if (!file || !supervisorFresh(file, now)) return undefined
  const pid = file.supervisor.pid
  return pid > 1 ? pid : undefined
}

/**
 * The peer's pid when it is the live holder of supervisor.lock (the Mac helper, `supervise`, which hosts the SDK agents while workers.json
 * names the app); undefined for anyone else, a dead holder, or a peer that cannot be read.
 */
export function lockHolderPeer(home: string, peer: number | undefined): number | undefined {
  return peer !== undefined && peer === lockHolder(home)?.pid ? peer : undefined
}

/**
 * The pids that may be the parent of an SDK child: the live holder of supervisor.lock (the Mac helper, while workers.json names the app)
 * and workers.json's supervisor while its heartbeat is fresh.
 */
export function supervisorPids(home: string, now: number): number[] {
  return [lockHolder(home)?.pid, recordedSupervisor(home, now)].filter((p) => p !== undefined)
}

/** Is a process with this pid there?(EPERM means there is one that is not ours.) */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * The claude a hook sits under IS the child the host recorded (the live record's `child`, from the host's own spawn), it is alive, and its
 * parent is still the recorded supervisor (read from the system again). One more link, a sibling, a nested claude, or a pid reused after
 * the supervisor died (the child was reparented) is not that.
 */
export function childUnderSupervisor(
  claude: number,
  recordedChild: number | null,
  supervisor: number,
  ppidOf: (pid: number) => number | undefined,
  alive: (pid: number) => boolean = pidAlive,
): boolean {
  if (recordedChild === null || claude !== recordedChild) return false
  if (!alive(supervisor) || !alive(claude)) return false
  return ppidOf(claude) === supervisor
}

/** A retained bridge spans SDK queries. Verify the current child's birth token and parent on each lookup. */
export function hostedMainPids(home: string, parentOf: (pid: number) => number | undefined): readonly number[] {
  const live = readMainLive(home)
  if (!live?.child || !live.start || !sameStart(live.start, processStartTime(live.child))) return []
  const supervisor = lockHolder(home)
  return supervisor && live.child !== supervisor.pid && parentOf(live.child) === supervisor.pid ? [live.child] : []
}
