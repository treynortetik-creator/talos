// Which changes a computer that is not a Mac cannot take.
import type { ChronosChangeT } from '@talos-app/protocol'
import { ownerHost } from '../platform.ts'

/**
 * Why a change cannot be saved on this computer, or null. A Mac answers null for everything (launchd runs the tick). Off a Mac a
 * job that runs by itself in the background needs Chronos's own timer running there (on Linux a systemd user timer, which
 * Chronos's installer starts): `tickAlive` is whether the tick has beaten lately, never the platform alone (Pantheon 2026-11-15).
 * A job limited to the tools it lists is refused off a Mac whatever the timer: the narrow run it needs comes with Chronos's
 * runtime at a root-owned path, later (docs/SCHEDULES.md S3.9).
 */
export function headlessOffMac(change: ChronosChangeT, host = ownerHost(), tickAlive = false): string | null {
  if (host === 'mac') return null
  const set = change.op === 'create' ? change.draft : change.op === 'update' ? change.set : undefined
  const where = host === 'windows' ? 'this PC' : 'this computer'
  // a job limited to the tools it lists always runs in the background, whatever its runner says (Chronos never offers a
  // restricted job to a session): the fix is its permissions, so the words name them (Fable)
  if (set?.permissions === 'restricted')
    return `A job limited to the tools it lists can't run on ${where} yet. Give it full permissions: it then runs by itself, unattended, or in a Talos thread.`
  if (set?.runner === 'headless' && !tickAlive)
    return `This job would run by itself in the background, which needs the scheduler's background timer, and it isn't running on ${where}. Run the Talos installer again to start it (${where === 'this PC' ? 'on this PC, run Talos Setup again' : './install.sh in your Talos folder'}), or set the job to run in a Talos thread instead.`
  return null
}
