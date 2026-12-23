// What counts as a start that waits when starts overlap (held-start.ts, start-retry.ts `guardedBegin`), and what a park takes away.
import { expect, it } from 'bun:test'
import { FAKE_THREAD, fakeClock } from '@talos-app/testkit'
import { noteAsk, parkHeldStart } from '../../src/sdk-thread/held-start.ts'
import { freshEntry, makeRec } from '../../src/sdk-thread/rec.ts'

it('a cancelled wait for the pane engine leaves no stamp that keeps the router waiting', () => {
  const rec = makeRec(FAKE_THREAD.id, freshEntry(FAKE_THREAD), 'failed', null, {} as never)
  const clock = fakeClock()
  noteAsk(rec, 'restart')
  Object.assign(rec, { owed: true, holdSince: clock.now(), switchingUntil: clock.now() + 60_000 })
  rec.holdTimer = clock.setTimeout(() => undefined, 1_000)
  let saves = 0
  expect(parkHeldStart(rec, clock, () => saves++)).toEqual({ what: 'restart', message: 'cancelled' })
  expect(rec).toMatchObject({ holdSince: null, switchingUntil: null, holdTimer: null, owed: true })
  expect(saves).toBe(1)
})
