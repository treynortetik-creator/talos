import { expect, it } from 'bun:test'
import { MainStreamWatch } from '../src/supervisor/main-stream-watch.ts'

const lost = { type: 'system', subtype: 'api_retry', attempt: 1, error_status: null } as never
const busy = { type: 'system', subtype: 'api_retry', attempt: 2, error_status: 529 } as never
const said = { type: 'assistant', message: { content: [{ type: 'text', text: 'Back' }] } } as never
/** Runs a link that is lost for 20 s, answers with a 529 for 5 s, and so on; returns the seconds at which the owner is told. */
const flap = (w: MainStreamWatch, from: number, to: number) => {
  const told: number[] = []
  for (let s = from; s < to; s++) {
    if ((s - from) % 25 === 0) w.api(lost, s * 1000)
    if ((s - from) % 25 === 20) w.api(busy, s * 1000)
    if (w.apiNoticeDue(s * 1000)) told.push(s)
  }
  return told
}

it('a link that flips between lost and a server error tells the owner once, after 60 s of lost time (#2046)', () => {
  // lost 0-20, 25-45, 50-70: the 60th lost second is second 70, when the server answers, so it is said at the next loss
  expect(flap(new MainStreamWatch(), 0, 600)).toEqual([75])
})

it('a long outage told once is not told again after a server error in between (#2046)', () => {
  const w = new MainStreamWatch()
  w.api(lost, 0)
  expect(w.apiNoticeDue(60_000)).toBe(true)
  w.api(busy, 61_000)
  w.api(lost, 62_000)
  expect(w.apiDown).toBe(true)
  expect(w.apiNoticeDue(200_000)).toBe(false)
})

it('output from Claude ends the count, also while the last word was a server error: the next outage is told on its own (#2046)', () => {
  const w = new MainStreamWatch()
  w.api(lost, 0)
  expect(w.apiNoticeDue(60_000)).toBe(true)
  w.api(busy, 61_000) // not marked now
  expect(w.api(said, 62_000)).toBe(false) // nothing to publish, but the outage is over
  w.api(lost, 100_000)
  expect(w.apiNoticeDue(159_000)).toBe(false)
  expect(w.apiNoticeDue(160_000)).toBe(true)
})
