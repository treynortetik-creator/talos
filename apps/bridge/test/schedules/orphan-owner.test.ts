// N11 hardening: the start-up orphan sweep closes a session claim only when the bridge that owns it is gone.
// A second bridge (a test, another agent folder, a restart overlap) must not close a live bridge's run.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { openHistory } from '../../src/history-store.ts'
import { psInfo } from '../../src/lifecycle.ts'
import { InstanceRegistry } from '../../src/schedules/instances.ts'
import { startedKey } from '../../src/schedules/kv-prune.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import {
  ChronosBox,
  draft,
  MON_0700_EDT,
  SCHED_START_MS,
  type SchedHarness,
  sleep,
  startSched,
  tempHome,
  waitFor,
} from './harness.ts'

const AFTER_0730 = '2026-10-05T11:31:00Z'
const DS = '2026-10-05'
const RUN = 'r_01JBF3V7Q8K2M4N6P8R0S2T4V6'

setDefaultTimeout(t(30_000)) // a test that starts a bridge says SCHED_START_MS plus its own waits itself

/** The start (the bridge, the schedule loops armed), the sweep's marker wait (10 s at x3), the quiet-window ping (3 s at x3). */
const WITH_MARKER = SCHED_START_MS + t(30_000)
const QUIET = SCHED_START_MS + t(15_000)

let h: SchedHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** Every frame the relay sent before this has REACHED the bridge (it answers a ping at once, in order; its queues may still be working): it proves arrival, not that the bridge has finished with them. */
const pinged = async (x: SchedHarness) => {
  const nonce = `after-${newUlid().slice(-12)}`
  x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
  await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
}

/** A pid that existed and is certainly not running now. */
function deadPid(): number {
  const r = Bun.spawnSync(['true'])
  return r.pid
}

/** The start time the registry records for a pid, read the way the registry reads it (ps on macOS, /proc on Linux). */
const psStart = (pid: number): string => psInfo(pid)?.lstart ?? ''

/** What a bridge leaves in its home: instances/<id>.json. */
function record(home: string, instance: string, pid: number, startedAt: string, extra: object = {}) {
  const dir = join(home, 'instances')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${instance}.json`), JSON.stringify({ instance, pid, started_at: startedAt, ...extra }))
}

function boxWithClaimBy(owner: string): ChronosBox {
  const box = new ChronosBox(MON_0700_EDT)
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft())
  const r = box.api<{ ok: boolean }>(
    ['claim', 'daily-digest'],
    {
      run_id: RUN,
      ds: DS,
      fire_at: '2026-10-05T07:30:00-04:00',
      manual: true,
      again: false,
      runner: 'session',
      bridge_instance: owner,
    },
    AFTER_0730,
  )
  expect(r.ok).toBe(true)
  return box
}

const markers = (box: ChronosBox) => readdirSync(box.stateDir()).filter((f) => f.startsWith('failed-'))

/** `owner` null: the bridge died before its note of the claim reached the disk, so only Chronos knows who holds the run. */
async function startNext(box: ChronosBox, home: string, owner: string | null) {
  const run = { id: 'daily-digest', ds: DS, fire_at: null, instance: owner, claimed_at: Date.parse(AFTER_0730) }
  if (owner !== null) writeFileSync(join(home, 'schedules-meta.json'), JSON.stringify({ inflight: { [RUN]: run } }))
  h = await startSched({ box, home, now: AFTER_0730, instance: 'bi_next' })
  const svc = h.bridge.ctx.schedules
  await waitFor(() => svc?.armed === true, 15_000, 'the schedule loops to arm') // armed = the start-up sweep has run
  return h
}

describe('orphan sweep only closes claims whose owner is gone', () => {
  test(
    'a claim owned by a live instance (running pid) is not closed by another instance starting',
    async () => {
      const home = tempHome('ow')
      record(home, 'bi_live', process.pid, psStart(process.pid))
      const box = boxWithClaimBy('bi_live')
      const x = await startNext(box, home, 'bi_live')
      await x.advance(5 * 60_000) // the start-up sweep ran before armed; this lets the five minutes' timers fire
      await pinged(x) // start point (bridge side: the ping has reached the bridge); then a quiet window
      await sleep(t(50))
      expect(markers(box)).toEqual([])
    },
    QUIET,
  )

  test(
    'a claim owned by a dead instance (pid not running) is closed as session_ended',
    async () => {
      const home = tempHome('ow')
      record(home, 'bi_dead', deadPid(), 'Mon Jan  1 00:00:00 2024')
      const box = boxWithClaimBy('bi_dead')
      await startNext(box, home, 'bi_dead')
      await waitFor(() => markers(box).length > 0, 10_000, 'the failed- marker')
      expect(markers(box)).toEqual(['failed-daily-digest-2026-10-05'])
    },
    WITH_MARKER,
  )

  test(
    'with no note of the claim: a dead owner is closed, a living one and a nameless one are left alone',
    async () => {
      for (const [owner, closed] of [
        ['bi_dead', 1],
        ['bi_live', 0],
        ['', 0],
      ] as const) {
        const home = tempHome('ow')
        record(home, 'bi_dead', deadPid(), 'Mon Jan  1 00:00:00 2024')
        record(home, 'bi_live', process.pid, psStart(process.pid))
        const box = boxWithClaimBy(owner)
        await startNext(box, home, null) // armed = the start-up sweep has run
        expect([owner, markers(box).length]).toEqual([owner, closed])
        await h?.stop()
        h = undefined
      }
    },
    3 * WITH_MARKER,
  )

  test(
    "with no note of the claim, a thread's own run that is still going stays open",
    async () => {
      const home = tempHome('ow')
      record(home, 'bi_old', deadPid(), 'Mon Jan  1 00:00:00 2024')
      const box = boxWithClaimBy('bi_old')
      // on disk before the next bridge starts: the thread was told GO for the run, and its session lives on
      const before = openHistory(join(home, 'history.sqlite'))
      new WorkerStore(before.db).claim(RUN, 'worker:trip', Date.parse(AFTER_0730))
      before.kvSet(startedKey(RUN), 'trip')
      before.close()
      const session = (state: string, at: number) =>
        writeFileSync(
          join(home, 'workers.json'),
          JSON.stringify({
            v: 1,
            supervisor: { pid: 1, heartbeat_at: new Date(at).toISOString(), workers_supported: true },
            threads: { trip: { state, tmux: 't-trip', cwd: home } },
          }),
        )
      session('busy', Date.parse(AFTER_0730))
      const x = await startNext(box, home, null) // armed = the start-up sweep has run
      expect(x.bridge.ctx.schedules?.workers.read()?.threads.trip?.state).toBe('busy') // the file really is read
      expect(markers(box)).toEqual([])
      session('parked', x.clock.now() + 60_000) // the session is over: now the run is nobody's
      await x.advance(60_000)
      await waitFor(() => markers(box).length > 0, 10_000, 'the failed- marker')
    },
    WITH_MARKER,
  )
})

describe('InstanceRegistry host', () => {
  test('a record from another host is unknown, even with a running pid; the same host is alive; no host (older record) is alive', () => {
    const dir = join(tempHome('ow'), 'instances')
    const here = new InstanceRegistry(dir, { host: () => 'Studio' })
    here.register('bi_a')
    expect(JSON.parse(readFileSync(join(dir, 'bi_a.json'), 'utf8')).host).toBe('Studio')
    expect(here.stateOf('bi_a')).toBe('alive')
    expect(new InstanceRegistry(dir, { host: () => 'Laptop' }).stateOf('bi_a')).toBe('unknown')
    record(join(dir, '..'), 'bi_old', process.pid, psStart(process.pid))
    expect(here.stateOf('bi_old')).toBe('alive')
  })
})
