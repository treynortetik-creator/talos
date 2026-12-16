// A heartbeat source runs in a process group of its own and outlives a bridge crash. While it runs, the store holds its group id,
// the command it was started with and its start time (`running`). At bridge start, before any slot, this kills what a crash left:
// a group only if it is still alive and it is the one that was recorded. A group nobody recorded is never touched.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { PsInfo } from '../lifecycle.ts'
import { sameStart } from '../proc-identity.ts'
import { isPlaceholder, killGroup, processInfo } from './spawn.ts'
import { loadStore, type Running, saveStore } from './store.ts'

/** Every job's store: live and shadow. */
const STORE_FILE = /^heartbeat-state\..+\.json$/

type Verdict = 'kill' | 'clear' | 'keep'

/** Whether a group with this id exists: `foreign` when it does but this user may not signal it (so it is not ours). */
function groupState(pgid: number): 'alive' | 'gone' | 'foreign' {
  try {
    process.kill(-pgid, 0)
    return 'alive'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'foreign' : 'gone'
  }
}

/** Is this process running? EPERM means it is (another user's). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function judge(
  r: Running,
  info: (pid: number) => Promise<PsInfo | 'gone' | 'unknown'>,
  bridgeAlive: (pid: number) => boolean,
): Promise<Verdict> {
  if (r.pgid <= 1 || r.pgid === process.pid || r.pgid === process.ppid) return 'clear'
  if (groupState(r.pgid) !== 'alive') return 'clear' // gone is gone, whoever started it
  // Alive, and started by a bridge that is still running (the old one, while this one starts over it): its source is live, not left behind.
  if (r.bridge_pid !== undefined && r.bridge_pid !== process.pid && bridgeAlive(r.bridge_pid)) return 'keep'
  // A group id cannot be handed out again while its group still has a member. So if the leader is gone and the group is alive, it
  // is the recorded one; if the leader is there, it must be the process that was recorded (same command, same start time).
  let leader = await info(r.pgid)
  // "(sh)": the process is between fork and exec, so its command cannot be read yet: ask again briefly, and never kill on it
  for (let i = 0; i < PLACEHOLDER_TRIES && typeof leader !== 'string' && isPlaceholder(leader.command); i++) {
    await new Promise((res) => setTimeout(res, PLACEHOLDER_WAIT_MS))
    leader = await info(r.pgid)
  }
  if (leader === 'unknown') return 'keep' // ps did not answer: no proof either way, the next start looks again
  if (leader === 'gone') return 'kill'
  if (isPlaceholder(leader.command)) return 'keep' // still not confirmed: the next start looks again
  return sameProcess(r, leader) ? 'kill' : 'clear'
}

const PLACEHOLDER_TRIES = 5
const PLACEHOLDER_WAIT_MS = 100

/**
 * Is the live leader the process that was recorded? The start time, when recorded, must be the same (with the pid, that is
 * the identity). The command is recorded as spawned (argv); ps prints the command line, which for a script is its interpreter
 * and then the script (`/bin/sh /path/rec.sh`), so the recorded argv must be the line or its end. A record from before the argv
 * change holds ps's own line, which matches itself.
 */
export function sameProcess(r: Pick<Running, 'command' | 'lstart'>, leader: PsInfo): boolean {
  if (r.lstart !== undefined && !sameStart(r.lstart, leader.lstart)) return false
  if (leader.command === r.command) return true
  return r.lstart !== undefined && r.command.length > 0 && leader.command.endsWith(` ${r.command}`)
}

/**
 * Call it inside the schedule queue. The verdicts take a while (ps), so the store is read again right before the write and only the
 * records that were judged are removed from that fresh copy: a record another writer added in between is never dropped.
 */
export async function reapOrphans(
  home: string,
  log: (msg: string, f?: Record<string, unknown>) => void,
  deps: {
    info?: (pid: number) => Promise<PsInfo | 'gone' | 'unknown'>
    bridgeAlive?: (pid: number) => boolean
  } = {},
): Promise<{ killed: number[] }> {
  const killed: number[] = []
  let files: string[]
  try {
    files = readdirSync(home).filter((f) => STORE_FILE.test(f))
  } catch {
    return { killed }
  }
  for (const f of files) {
    const path = join(home, f)
    const { store, corrupt } = loadStore(path, false) // a store that cannot be read is left exactly where it is
    if (corrupt || !Object.keys(store.running).length) continue
    const judged: Array<[string, Running]> = []
    for (const [id, r] of Object.entries(store.running)) {
      const v = await judge(r, deps.info ?? processInfo, deps.bridgeAlive ?? pidAlive)
      if (v === 'keep') continue
      if (v === 'kill') {
        killGroup(r.pgid, true) // the group only: a lone-pid signal could hit a process that reused the number
        killed.push(r.pgid)
        log('heartbeat source left running by an earlier bridge was stopped', { source: id })
      }
      judged.push([id, r])
    }
    if (!judged.length) continue
    try {
      const fresh = loadStore(path, false)
      if (fresh.corrupt) continue
      for (const [id, r] of judged) if (fresh.store.running[id]?.pgid === r.pgid) delete fresh.store.running[id]
      saveStore(path, fresh.store)
    } catch (e) {
      log('heartbeat store not saved after the sweep', { error: (e as Error).message })
    }
  }
  return { killed }
}
