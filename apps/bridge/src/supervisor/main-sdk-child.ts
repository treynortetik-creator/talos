import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { writeJsonAtomic } from '../fsutil.ts'
import { SdkOptionsRefused } from '../sdk-thread/options.ts'
import { type Spawned, spawnDetached } from '../sdk-thread/spawn.ts'
import type { MainDeps } from './main-deps.ts'

/** What the spawn of Main's SDK child needs from MainSdkHost (main-sdk.ts): whether this launch is still the live one, and where the child's identity goes. */
export type MainSpawnSeat = {
  /** False once the host halted or a newer launch replaced this one's input: no child may start then. */
  active: () => boolean
  audit: MainDeps['audit']
  /** A cleanup problem for the owner's thread. */
  report: (text: string) => void
  /** False while Main rests (no turn, no background task). */
  working: () => boolean
  /** The record of the child's pid and start time, so a restart of the bridge can find and stop it. */
  processFile: string
  /** The spawn's stderr/exit diagnostics, kept for a start failure. */
  spawned: (child: Spawned) => void
  /** The child's identity is known: the host holds it before the record is written. */
  adopt: (proc: { pid: number; start: string }) => void
  /** The record is on disk: the host publishes the pid. */
  recorded: (pid: number) => void
}

/** The SDK's `spawnClaudeCodeProcess` for Main: a detached child whose pid and start time are recorded before the SDK uses it. */
export function mainSpawn(seat: MainSpawnSeat): (o: SpawnOptions) => SpawnedProcess {
  return (o) => {
    if (!seat.active()) throw new Error('Main’s SDK launch is no longer active.')
    const child = spawnDetached(o, {
      audit: seat.audit,
      reportCleanupProblem: seat.report,
      working: seat.working,
    })
    seat.spawned(child)
    if (child.pid !== null && child.start === null) {
      child.proc.kill('SIGTERM')
      throw new SdkOptionsRefused('Main’s process identity could not be verified.')
    }
    if (child.pid !== null && child.start !== null) {
      const proc = { pid: child.pid, start: child.start }
      seat.adopt(proc)
      try {
        writeJsonAtomic(seat.processFile, proc, 0o600, { durable: true })
      } catch {
        child.proc.kill('SIGKILL')
        throw new SdkOptionsRefused('Main could not save its process record.')
      }
      seat.recorded(child.pid)
    }
    return child.proc
  }
}
