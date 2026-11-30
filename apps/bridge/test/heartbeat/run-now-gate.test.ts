// Run now on a heartbeat (docs/HEARTBEAT.md "A test before turning on"). A DISABLED heartbeat in live mode with no fresh passing test
// of its exact settings runs all the same (audit #10: the test gate is a warning, not a refusal), and the owner gets a plain line
// in the job's thread: it has not been tested yet, and how to test it. A tested one, an enabled one and a shadow one run with no
// line. Real bridge, real Chronos CLI, real source scripts.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HEARTBEAT_META_KEY, heartbeatConfigHashOf } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HOW_TO_TEST, RUN_NOW_UNREADABLE, recordPass, TEST_REQUIRED } from '../../src/heartbeat/tested.ts'
import { draft, longTimeouts, type SchedHarness, startSched, waitFor } from '../schedules/harness.ts'
import { cmd, config, item, ok, printing, tmpDir } from './kit.ts'

longTimeouts()
setDefaultTimeout(t(120_000))

const T0930 = '2026-10-05T13:30:00Z' // before the 09:45 slot, so the clock never runs it
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

// biome-ignore lint/suspicious/noExplicitAny: a test's view of JSON files it reads
type J = any
const side = () =>
  existsSync(join(h.home, 'schedules-meta.json'))
    ? JSON.parse(readFileSync(join(h.home, 'schedules-meta.json'), 'utf8'))
    : {}
const runNowRuns = () =>
  Object.values((side().runs ?? {}) as Record<string, J>).filter((r) => r.id === 'beat' && r.trigger === 'run_now')

const untestedLines = () =>
  h.relay.frames.filter(
    (r) =>
      r.direction === 'from_bridge' &&
      r.frame.type === 'reply' &&
      r.frame.message?.author === 'system' &&
      String(r.frame.message?.text ?? '').includes("hasn't been tested"),
  )
/** Run now, which is acked, and the source runs. */
async function runNowRuns_(stdin: string) {
  const f = await h.app.runScheduleNow('beat')
  await h.app.expectFrame('ack', (r) => r.ref === f.id, { direction: 'in' })
  await waitFor(() => existsSync(stdin), 30_000, 'the source to run')
}

async function begin(mode: 'live' | 'shadow', enabled: boolean, extra: Record<string, unknown> = {}) {
  const dir = tmpDir('hb-rn-')
  const probe = printing(dir, 'probe', ok([item('a')]))
  const cfg = config([cmd('probe', probe)], { mode })
  h = await startSched({
    now: T0930,
    jobs: [
      draft({
        id: 'beat',
        name: 'Heartbeat',
        enabled,
        when: { type: 'times', days: 'weekdays', times: ['09:45', '12:15', '14:45', '17:15'] },
        catchup_min: 60,
        meta: { [HEARTBEAT_META_KEY]: { ...cfg, ...extra } } as never,
      }),
    ],
    heartbeat: { secondMs: 200 },
  })
  return { cfg, stdin: probe.replace(/\.sh$/, '.stdin') }
}

describe('Run now on a heartbeat: the test is a warning, not a gate', () => {
  test('a DISABLED live heartbeat with no passing test runs, and the owner is told it has not been tested and how', async () => {
    const { stdin } = await begin('live', false)
    await runNowRuns_(stdin)
    await waitFor(() => untestedLines().length === 1, 10_000, 'the untested line')
    const line = untestedLines()[0]?.frame
    const text = line?.type === 'reply' ? String(line.message?.text ?? '') : ''
    expect(text).toBe(`Heartbeat "Heartbeat" hasn't been tested with these settings yet. ${HOW_TO_TEST}`)
    await waitFor(() => runNowRuns().length === 1, 10_000, 'the run recorded')
  })

  test('a DISABLED live heartbeat with a fresh pass for its exact settings runs, with no warning', async () => {
    const { cfg, stdin } = await begin('live', false)
    recordPass(h.home, heartbeatConfigHashOf(cfg), h.clock.now())
    await runNowRuns_(stdin)
    await new Promise((r) => setTimeout(r, t(1500)))
    expect(untestedLines()).toEqual([])
  })

  test('a pass for other settings is no pass: it runs, with the warning', async () => {
    const { cfg, stdin } = await begin('live', false)
    recordPass(h.home, heartbeatConfigHashOf({ ...cfg, wake_cap_per_day: 1 }), h.clock.now())
    await runNowRuns_(stdin)
    await waitFor(() => untestedLines().length === 1, 10_000, 'the untested line')
  })

  test('a DISABLED live heartbeat whose settings do not parse strictly is refused, as Turn on refuses them: nothing runs', async () => {
    const { stdin } = await begin('live', false, { future_key: 1 })
    const f = await h.app.runScheduleNow('beat')
    const e = await h.app.expectFrame('error', (r) => r.ref === f.id, { direction: 'in', timeoutMs: 8000 })
    expect(e.code).toBe('schedule_invalid')
    expect(e.message).toBe(RUN_NOW_UNREADABLE)
    expect(e.message).toContain(TEST_REQUIRED)
    expect((e.fields as Array<{ path: string }> | undefined)?.[0]?.path).toBe('test_required')
    await new Promise((r) => setTimeout(r, t(1500)))
    expect(existsSync(stdin)).toBe(false)
    expect(runNowRuns()).toEqual([])
    expect(untestedLines()).toEqual([])
  })

  test('a DISABLED SHADOW heartbeat runs with no test and no warning (it only records)', async () => {
    const { stdin } = await begin('shadow', false)
    await runNowRuns_(stdin)
    await new Promise((r) => setTimeout(r, t(1500)))
    expect(untestedLines()).toEqual([])
  })

  test('an ENABLED live heartbeat keeps running by hand, with no warning (existing heartbeats keep running)', async () => {
    const { stdin } = await begin('live', true)
    await runNowRuns_(stdin)
    await new Promise((r) => setTimeout(r, t(1500)))
    expect(untestedLines()).toEqual([])
  })

  test('a STALE snapshot (enabled, shadow) does not hide the warning when the fresh read says disabled + live with no pass', async () => {
    const { cfg, stdin } = await begin('shadow', true)
    // the bridge holds a good snapshot (enabled, shadow) ...
    await waitFor(
      () => (h.bridge.ctx.schedules as never as { lastGood: unknown }).lastGood !== null,
      15_000,
      'a snapshot',
    )
    const etag = h.box
      .api<{ schedules: Array<{ id: string; etag: string }> }>(['snapshot'])
      .schedules.find((j) => j.id === 'beat')?.etag
    // ... then Chronos stops answering `snapshot` (the bridge keeps the stale one) while the job on disk changes underneath it
    copyFileSync(h.box.bin, `${h.box.bin}.orig`)
    writeFileSync(h.box.bin, `#!/bin/sh\ncase "$*" in *snapshot*) exit 1;; esac\nexec '${h.box.bin}.orig' "$@"\n`)
    chmodSync(h.box.bin, 0o755)
    const sources = [cmd('probe', stdin.replace(/\.stdin$/, '.sh'), { id: 'new-source' })]
    h.box.change({
      op: 'update',
      id: 'beat',
      base_etag: etag,
      set: { enabled: false, meta: { [HEARTBEAT_META_KEY]: { ...cfg, mode: 'live', sources } } },
    })
    // the warning is judged on the job as it is now, not on the stale snapshot
    const f = await h.app.runScheduleNow('beat')
    await h.app.expectFrame('ack', (r) => r.ref === f.id, { direction: 'in' })
    await waitFor(() => untestedLines().length === 1, 10_000, 'the untested line')
  })

  test('a STALE snapshot (enabled, shadow) does not let through settings the fresh read cannot parse strictly: refused, nothing runs', async () => {
    const { cfg, stdin } = await begin('shadow', true)
    await waitFor(
      () => (h.bridge.ctx.schedules as never as { lastGood: unknown }).lastGood !== null,
      15_000,
      'a snapshot',
    )
    const etag = h.box
      .api<{ schedules: Array<{ id: string; etag: string }> }>(['snapshot'])
      .schedules.find((j) => j.id === 'beat')?.etag
    copyFileSync(h.box.bin, `${h.box.bin}.orig`)
    writeFileSync(h.box.bin, `#!/bin/sh\ncase "$*" in *snapshot*) exit 1;; esac\nexec '${h.box.bin}.orig' "$@"\n`)
    chmodSync(h.box.bin, 0o755)
    h.box.change({
      op: 'update',
      id: 'beat',
      base_etag: etag,
      set: { enabled: false, meta: { [HEARTBEAT_META_KEY]: { ...cfg, mode: 'live', future_key: 1 } } },
    })
    const f = await h.app.runScheduleNow('beat')
    const e = await h.app.expectFrame('error', (r) => r.ref === f.id, { direction: 'in', timeoutMs: 8000 })
    expect(e.code).toBe('schedule_invalid')
    expect(e.message).toBe(RUN_NOW_UNREADABLE)
    await new Promise((r) => setTimeout(r, t(1500)))
    expect(existsSync(stdin)).toBe(false)
    expect(runNowRuns()).toEqual([])
  })
})
