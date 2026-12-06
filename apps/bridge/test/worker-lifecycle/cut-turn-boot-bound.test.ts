import { expect, it } from 'bun:test'
import { WorkerEntry } from '@talos-app/protocol'
import { fakeClock, fakeWorkerPort } from '@talos-app/testkit'
import { CutTurns } from '../../src/worker-lifecycle/cut-turn-wiring.ts'
import { depsOf } from '../../src/worker-lifecycle/port.ts'
import { blankWorker } from '../../src/worker-lifecycle/worker-blank.ts'
import { testTempDir } from '../temp-dirs.ts'

function setup() {
  const clock = fakeClock('2026-11-10T12:00:00.000Z')
  const fake = fakeWorkerPort(clock, { home: testTempDir('talos-cut-bound-') })
  const cuts = new CutTurns(depsOf(fake.port, fake.clock, { publish: undefined, event: undefined }), () => {})
  const worker = blankWorker(
    'trip',
    WorkerEntry.parse({
      state: 'busy',
      session_id: '11111111-2222-3333-4444-999999999999',
      tmux: 't-trip',
      cwd: '/home/alex/trip',
      turn_started_at: new Date(fake.wall()).toISOString(),
    }),
  )
  worker.nonce = 'cd'.repeat(16)
  return { clock, fake, cuts, worker }
}

it('a forward wall-clock step cannot widen the reap after a live worker crashes', async () => {
  const { clock, fake, cuts, worker } = setup()
  const startedAtBoot = fake.boot()
  cuts.pointerEntered(worker)
  clock.advance(5000)
  fake.jumpWall(3_600_000)

  cuts.crashed(worker, cuts.exiting(worker))
  await cuts.reapCut(worker)

  expect(fake.reapFroms).toEqual([startedAtBoot])
})

it('a restart that cuts a live turn without a boot bound does not reap by its wall time', async () => {
  const { cuts, fake, worker } = setup()
  worker.afterPark = { fresh: false }

  cuts.atRestart(worker, 'busy', 'stop_limit', 'parked')
  await cuts.reapCut(worker)

  expect(worker.cut).toBeDefined()
  expect(fake.reapFroms).toEqual([])
})

it('an adopted gone worker can still use the only available start time from its saved entry', async () => {
  const { clock, fake, cuts, worker } = setup()
  const startedAtBoot = fake.boot()
  clock.advance(5000)

  await cuts.gone(worker, worker.entry, false, worker.nonce ?? null)

  expect(fake.reapFroms).toEqual([startedAtBoot])
})

it('an adopted gone worker prefers its saved boot bound when both clocks are present', async () => {
  const { clock, fake, cuts, worker } = setup()
  const startedAtBoot = fake.boot()
  cuts.restore(worker, { turn_from_boot: startedAtBoot })
  clock.advance(5000)
  fake.jumpWall(3_600_000)

  await cuts.gone(worker, worker.entry, false, worker.nonce ?? null)

  expect(fake.reapFroms).toEqual([startedAtBoot])
})
