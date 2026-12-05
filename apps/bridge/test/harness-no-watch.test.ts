// startHarness opens no real fs.watch by default; a test that reads watchHits on such a harness fails loudly, not by timing out.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { fakeClock, t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, startHarness } from './helpers.ts'
import { type SchedHarness, startSched } from './schedules/harness.ts'

setDefaultTimeout(t(30_000) + HARNESS_START_MS)

let h: Harness | undefined
let sh: SchedHarness | undefined
afterEach(async () => {
  await h?.stop()
  await sh?.stop()
  h = undefined
  sh = undefined
})

/** The bridge's own, the apps list's and the schedule service's open watchers (private lists, read by name). */
const open = (x: Harness) => ({
  home: (x.bridge as unknown as { watchers: unknown[] }).watchers.length,
  apps: (x.bridge.ctx.apps as unknown as { watchers: unknown[] } | undefined)?.watchers.length ?? 0,
  sched: (x.bridge.ctx.schedules as unknown as { watchers: unknown[] } | undefined)?.watchers.length ?? 0,
})

test('a default harness has its watchers off: reading watchHits throws and names the home watch', async () => {
  h = await startHarness()
  expect(() => h?.bridge.watchHits).toThrow(/home watch is off/)
})

test('a default harness has no open watcher: home, apps list and schedule service', async () => {
  h = await startHarness({ env: { TALOS_APP_APPS: '1' } })
  expect(open(h)).toEqual({ home: 0, apps: 0, sched: 0 })
})

test('watch: true opens them: watchHits is readable and the home and apps watchers are open (the schedule one is the next test)', async () => {
  h = await startHarness({ watch: true, env: { TALOS_APP_APPS: '1' } })
  expect(typeof h.bridge.watchHits).toBe('object')
  const o = open(h)
  expect(o.home).toBeGreaterThan(0)
  expect(o.apps).toBeGreaterThan(0)
})

test('an explicit bridge option still wins over the harness default', async () => {
  h = await startHarness({ bridge: { homeWatch: true } })
  expect(typeof h.bridge.watchHits).toBe('object')
})

test("the schedule service: no watcher with scheduleWatch: false, a real one with scheduleWatch: 'real'", async () => {
  const count = (x: SchedHarness) => (x.bridge.ctx.schedules as unknown as { watchers: unknown[] }).watchers.length
  sh = await startSched({ scheduleWatch: false })
  expect(count(sh)).toBe(0)
  await sh.stop()
  sh = await startSched({ scheduleWatch: 'real' })
  expect(count(sh)).toBeGreaterThan(0)
})

const HOUR = 3_600_000
/** The bridge's poll interval and the apps list's tick (private fields, read by name). */
const ticks = (x: Harness) => ({
  poll: (x.bridge as unknown as { pollMs: number }).pollMs,
  apps: (x.bridge.ctx.apps as unknown as { deps: { tickMs?: number } } | undefined)?.deps.tickMs,
})

test('with no watch and no fake clock, the poll and the apps tick are parked for an hour', async () => {
  h = await startHarness({ env: { TALOS_APP_APPS: '1' } })
  expect(ticks(h)).toEqual({ poll: HOUR, apps: HOUR })
})

test('watch: true, or an injected clock, leaves the poll and the apps tick at their defaults', async () => {
  h = await startHarness({ watch: true, env: { TALOS_APP_APPS: '1' } })
  expect(ticks(h).poll).toBe(10_000)
  expect(h.bridge.ctx.apps).toBeDefined()
  expect(ticks(h).apps).not.toBe(HOUR)
  await h.stop()
  h = await startHarness({ clock: fakeClock(new Date().toISOString()), env: { TALOS_APP_APPS: '1' } })
  expect(ticks(h).poll).toBe(10_000)
  expect(h.bridge.ctx.apps).toBeDefined()
  expect(ticks(h).apps).not.toBe(HOUR)
})

test('a value the caller sets wins over the parked one', async () => {
  h = await startHarness({ env: { TALOS_APP_APPS: '1' }, bridge: { pollMs: 1234, apps: { tickMs: 5678 } } })
  expect(ticks(h)).toEqual({ poll: 1234, apps: 5678 })
})
