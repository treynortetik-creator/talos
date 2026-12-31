import { expect, test } from 'bun:test'
import { noticesFor } from '../../src/schedules/service-snapshot.ts'
import { Sidecar } from '../../src/schedules/sidecar.ts'
import { testTempDir } from '../temp-dirs.ts'

const id = 'daily-digest'
const now = () => Date.parse('2026-10-05T12:00:00Z')
const run_id = 'r_01J00000000000000000000000'
const noticesWith = async (summary?: string, outcomes: string[] = []) => {
  const reported: string[] = []
  const last_run = { run_id, ds: '2026-10-05', status: 'launch_stalled', summary }
  const snap = { schedules: [{ id, name: 'Digest', today: 'stalled', last_run }] }
  const sendDurable = ({ message }: { message: { text: string } }) => reported.push(message.text)
  const fake = {
    now,
    gate: () => true,
    iso: (ms: number) => new Date(ms).toISOString(),
    earlierMiss: () => undefined,
    chronos: () => ({ unsent: outcomes.map((outcome, i) => ({ id, outcome, run_id: run_id.slice(0, -1) + i })) }),
    threadOfJob: () => ({ id: 'general' }),
    ctx: { clock: { now }, store: { addMessage() {}, outboxGet() {} }, transport: { sendDurable } },
    sidecar: new Sidecar(testTempDir('notice-'), () => false), // no mark can reach the file
    reportFailure: (_s: unknown, status: string) => reported.push(status),
  }
  await noticesFor.call(fake as never, snap as never)
  if (outcomes.length) await noticesFor.call(fake as never, snap as never)
  return reported
}

test('only undelivered notices reach the thread, once per run, without a launch failure', async () => {
  const limit = "The plan's usage limit was reached, so it did not start."
  expect(await noticesWith(limit)).toEqual([])
  expect(await noticesWith(limit, ['late_once', 'ok'])).toEqual([
    expect.stringContaining('Run now'),
    'Scheduled job "Digest" finished.',
  ])
})
test('a real launch stall is still reported', async () => {
  expect(await noticesWith()).toEqual(['launch_stalled'])
})
