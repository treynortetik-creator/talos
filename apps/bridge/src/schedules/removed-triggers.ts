import { lastTriggerRemovedLine, type ScheduleT } from '@talos-app/protocol'
import type { ChronosAdapter } from './chronos-adapter.ts'

/**
 * What `schedules adopt` prints before it asks about a job that lost its last event trigger outside the app (#2439), or null.
 * Only advice: when the approved record can't be read there is nothing to say, and the approval, which writes it anew, goes on.
 */
export async function removedTriggersLine(
  chronos: Pick<ChronosAdapter, 'approved'>,
  job: ScheduleT,
): Promise<string | null> {
  if (job.triggers_count > 0) return null
  return lastTriggerRemovedLine(job, await chronos.approved(job.id).catch(() => null))
}
