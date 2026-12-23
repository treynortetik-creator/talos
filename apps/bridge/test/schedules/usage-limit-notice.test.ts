// A run Chronos stopped because the plan's usage limit was reached is recorded as `launch_stalled` (the status an older Talos still reads) with
// a summary that says why. Chronos has already told the owner in its own words, so the bridge must not add the "macOS may be waiting for
// permission" line or wake Main to repair it, while a genuine launch stall is still reported.
import { describe, expect, test } from 'bun:test'
import { noticesFor } from '../../src/schedules/service-snapshot.ts'

const snapOf = (summary?: string, today = 'ran', ds = '2026-10-05') =>
  ({
    schedules: [
      {
        id: 'daily-digest',
        name: 'Daily digest',
        today,
        last_run: {
          run_id: 'r_01J0000000000000000000000A',
          ds,
          status: 'launch_stalled',
          has_report: false,
          ...(summary === undefined ? {} : { summary }),
        },
      },
    ],
  }) as never

const noticesWith = async (summary?: string, today = 'ran', ds = '2026-10-05', slot = '2026-10-05') => {
  const reported: string[] = []
  const fake = {
    iso: (ms: number) => new Date(ms).toISOString(),
    now: () => Date.parse('2026-10-05T12:00:00Z'),
    missedSlot: () => slot,
    quietMiss: () => false,
    earlierMiss: () => undefined,
    markAll: () => true,
    sidecar: { wasNotified: () => false, waitingRepairOf: () => false },
    reportFailure: async (_s: unknown, status: string) => {
      reported.push(status)
    },
    managed: () => false,
  }
  await noticesFor.call(fake as never, snapOf(summary, today, ds))
  return reported
}

describe('a usage-limited run is not reported as a launch stall', () => {
  test("Chronos's own summary for it makes the bridge stay quiet", async () => {
    expect(
      await noticesWith(
        "The plan's usage limit was reached, so it did not start. It will run again by itself after the reset.",
      ),
    ).toEqual([])
  })
  test('a real launch stall (no summary) is still reported once', async () => {
    expect(await noticesWith()).toEqual(['launch_stalled'])
  })
})
