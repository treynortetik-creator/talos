// A reset history forgets which owner controls it already handed over, so the relay's replay of one (the frame was dispatched,
// the bridge crashed, the frame was never consumed) used to run it again: `clear` reached the mod twice, `fresh` woke the
// thread's session twice. The reset time is kept in the new history and a control the owner signed before it (plus the
// 2 minutes of phone clock the bridge accepts) is refused with a recorded result and run by nothing. Real inbound, real mod
// link, real damaged file. A plain restart (no reset) is the control group and behaves as before.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { ModControlT } from '@talos-app/protocol'
import { type FakeClock, FakeMod, fakeClock } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { withTrip, writeTrip } from './dedicated-trip.ts'
import { advanceSteps, type Harness, sleep, startHarness, tempHome } from './helpers.ts'
import { signingLink } from './mod-sign.ts'
import { durableSqlite } from './sqlite-durable.ts'

// this file damages history.sqlite on purpose and reopens it: SQLite syncs as the product runs (sqlite-test-seam.ts)
durableSqlite()

let h: Harness | undefined
let b2: Bridge | undefined
afterEach(async () => {
  await b2?.stop()
  b2 = undefined
  await h?.stop()
  h = undefined
})

const PAGE = 4096
function smashRoot(path: string, table: string) {
  const db = new Database(path)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const root = (db.query('SELECT rootpage AS r FROM sqlite_master WHERE name = ?').get(table) as { r: number }).r
  db.close()
  const fd = openSync(path, 'r+')
  writeSync(fd, Buffer.alloc(PAGE, 0xff), 0, PAGE, (root - 1) * PAGE)
  closeSync(fd)
}

function liveMod(bridge: Bridge, now: () => number) {
  const mod = new FakeMod({ clock: fakeClock() })
  const link = signingLink(bridge.ctx.mod, now)
  const file = () => readFileSync(bridge.ctx.paths.modKey, 'utf8').trim()
  expect(link.hello(file())).toEqual({ ok: true })
  const sync = (): ModControlT[] => {
    const r = link.sync(mod.syncRequest(file()))
    if (!r.ok) throw new Error(r.message)
    return r.response.controls
  }
  sync()
  return sync
}

function writeWorkers(home: string, now: number) {
  writeTrip(home, { pane_pid: pgidOf(process.pid) }, now, true)
}
async function start() {
  h = await startHarness({
    home: tempHome('talos-hist-ctl-'),
    config: withTrip,
  })
  return h
}

/** Stops the first bridge, optionally damages its history, and starts a second one on the same relay and a clock of its own. */
async function restart(x: Harness) {
  await x.bridge.stop()
  Bun.gc(true) // the stopped bridge's database handle must really be gone before its file is damaged and moved
  smashRoot(join(x.home, 'history.sqlite'), 'messages')
  const clock = fakeClock(new Date().toISOString())
  const env = loadEnv({
    TALOS_APP_HOME: x.home,
    TALOS_APP_RELAY_URL: x.relay.httpUrl,
    TALOS_APP_BRIDGE: '1',
  })
  const b = await Bridge.create({ env, logger: nullLogger, clock, inbound: { settleMs: 20, maxSettleMs: 200 } })
  b.setEmit(async () => {})
  b2 = b
  b.start()
  // the bridge's timers are on the injected clock: nudge it until the socket is up
  await ticking(clock, () => !!b.client?.connected, 'reconnect')
  // frames the app signs from here on carry the second bridge's time
  const app = x.app as unknown as { sign: (f: Record<string, unknown>) => Promise<Record<string, unknown>> }
  const realSign = app.sign.bind(x.app)
  app.sign = (f) => realSign({ ...f, ts: new Date(clock.now()).toISOString() })
  return { b, clock }
}

/** Nudges the injected clock until `cond` holds (the bridge's settle timers are on it). */
async function ticking(clock: FakeClock, cond: () => boolean, what: string) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > 20_000) throw new Error(`timed out waiting for ${what}`)
    clock.advance(50)
    await sleep(20)
  }
}

const results = (x: Harness, controlId: string) =>
  x.relay.frames
    .filter(
      (r) => r.direction === 'from_bridge' && r.raw.type === 'session.control.result' && r.raw.control_id === controlId,
    )
    .map((r) => r.raw as { ok: boolean; code?: string })

const wake = (x: Harness) => join(x.home, 'workers', 'trip', 'control')

describe('an owner control replayed after the history was reset', () => {
  test('thread.session.control fresh, already acted on, does not write a second wake; it is answered as stale', async () => {
    await start()
    writeWorkers((h as Harness).home, Date.now())
    const f = await (h as Harness).app.sendThreadSessionControl('trip', 'fresh')
    await (h as Harness).relay.expectFrame('session.control.result', (r) => r.control_id === f.control_id, {
      answerTo: f,
      direction: 'from_bridge',
      timeoutMs: 5000,
    })
    expect(existsSync(wake(h as Harness))).toBe(true)
    rmSync(wake(h as Harness)) // the supervisor takes wakes
    const { clock } = await restart(h as Harness)
    writeWorkers((h as Harness).home, clock.now())
    ;(h as Harness).relay.sendToBridge(f as never)
    await ticking(
      clock,
      () => results(h as Harness, f.control_id as string).some((r) => r.code === 'control_stale'),
      'the answer',
    )
    expect(existsSync(wake(h as Harness))).toBe(false)
  })

  test('controls signed after the reset run: one signed inside the 2 minutes of phone clock is still refused, one after them runs', async () => {
    await start()
    const { b, clock } = await restart(h as Harness)
    await advanceSteps(clock, 60_000, 20_000, b.client) // a minute after the reset: inside the margin
    const early = await (h as Harness).app.sendSessionControl('general', { action: 'clear' })
    await ticking(clock, () => results(h as Harness, early.control_id as string).length > 0, 'the early answer')
    expect(results(h as Harness, early.control_id as string)[0]).toMatchObject({ ok: false, code: 'control_stale' })
    await advanceSteps(clock, 120_000, 20_000, b.client) // three minutes after the reset
    const syncLate = liveMod(b, () => clock.now()) // the mod says hello again after three minutes
    const late = await (h as Harness).app.sendSessionControl('general', { action: 'clear' })
    const got: ModControlT[] = []
    await ticking(clock, () => got.push(...syncLate()) > 0, 'the control to reach the mod')
    expect(got.map((c) => c.control_id)).toEqual([late.control_id]) // only the late one: the early one never reached the mod
    writeWorkers((h as Harness).home, clock.now())
    const fresh = await (h as Harness).app.sendThreadSessionControl('trip', 'fresh')
    await ticking(clock, () => existsSync(wake(h as Harness)), 'the wake')
    expect(results(h as Harness, fresh.control_id as string).every((r) => r.code !== 'control_stale')).toBe(true)
  })
})
