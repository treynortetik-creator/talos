// Re-review of PR #97 at 54c2cb9. Each test below FAILS at 54c2cb9 and names the finding it pins. Real bridge, real Chronos,
// injected clock; a wrapper around `chronos` stalls one `api version`, the same way read-path.test.ts does.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScheduleSnapshot } from '@talos-app/protocol'
import {
  ChronosBox,
  draft,
  longTimeouts,
  MON_0700_EDT,
  type Req,
  type SchedHarness,
  sleep,
  startSched,
  waitFor,
} from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const BUDGET_MS = 3000 // comfortably above a real `api version`; the stalled call sleeps 30 s, so it still times out

async function snapshotOf(x: SchedHarness) {
  const f = await x.app.listSchedules()
  const s = await x.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
    answerTo: f,
    direction: 'in',
    timeoutMs: 10_000,
  })
  return ScheduleSnapshot.parse(s.snapshot)
}

/** A `chronos` whose next `api version` stalls, once, whenever `arm()` was called. */
function stallable(box: ChronosBox) {
  const dir = mkdtempSync(join(tmpdir(), 'talos-stall-'))
  const bin = join(dir, 'chronos')
  const flag = join(dir, 'stall-next')
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = api ] && [ "$2" = version ] && [ -e '${flag}' ]; then rm -f '${flag}'; exec sleep 30; fi\nexec '${box.bin}' "$@"\n`,
  )
  chmodSync(bin, 0o755)
  return {
    bin,
    arm: () => writeFileSync(flag, ''),
    fired: () => !existsSync(flag),
  }
}

/** The first look after start: `start()` holds the queue, so this returns once discovery and the start-up work are done. */
async function startedWith(x: SchedHarness) {
  const snap = await snapshotOf(x)
  await sleep(50) // arm() runs just after the queue drains
  return snap
}

const note = (x: SchedHarness) => x.bridge.ctx.schedules?.discoveryNote() ?? 'no schedule service'

describe('a Chronos that is merely slow (finding H1, H2, H3)', () => {
  // timing-ok: longTimeouts() above gives every test here its time, and only the injected clock moves
  test('H1: one slow periodic re-discovery keeps the working adapter, the job list, and sends no `removed`', async () => {
    const box = new ChronosBox(MON_0700_EDT)
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    box.create(draft())
    const s = stallable(box)
    h = await startSched({ box, env: { TALOS_APP_CHRONOS_BIN: s.bin }, discoveryTimeoutMs: BUDGET_MS })
    expect((await startedWith(h)).schedules.map((j) => j.id)).toEqual(['daily-digest'])
    s.arm()
    utimesSync(s.bin, 1, 1) // only a changed program is asked again
    await h.advance(5 * 60_000 + 1_000) // the 5-minute rediscover asks, and this one probe misses its budget
    await waitFor(s.fired, 10_000, 'the stalled probe')
    const during = await snapshotOf(h) // queued behind the rediscover, so this is what the owner sees after it
    expect(during.schedules.map((j) => j.id)).toEqual(['daily-digest'])
    expect(note(h)).toStartWith('discovery=ready')
    await h.advance(31_000) // the next 30 s refresh, still before the 60 s retry
    await snapshotOf(h)
    await h.relay.expectNoFrame('schedule.status', (f) => f.removed.length > 0, 100)
  })

  test('H2: a Chronos that did not answer is not reported as not_installed (the install screen)', async () => {
    const box = new ChronosBox(MON_0700_EDT)
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    box.create(draft())
    const s = stallable(box)
    s.arm()
    h = await startSched({ box, env: { TALOS_APP_CHRONOS_BIN: s.bin }, discoveryTimeoutMs: BUDGET_MS })
    const snap = await startedWith(h)
    expect(snap.health.issues.map((i) => i.code)).toContain('adapter_timeout')
    // emptyKind (apps/web/src/features/schedules/logic.ts) keys on this field: not_installed is the Chronos install screen
    expect(snap.health.state).not.toBe('not_installed')
  })
})
