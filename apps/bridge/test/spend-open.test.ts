// A phone opening the app (a signed history.request) lets the company spend meter ask again when its reading is stale; an unsigned
// one does not (it is refused before anything else). Real bridge over the fake relay; the run is a stub, never a claude.
import { afterEach, expect, test } from 'bun:test'
import { newUlid } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { SpendMeter } from '../src/usage/spend-meter.ts'
import { eventually, type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const meterThatCounts = () => {
  let runs = 0
  const meter = new SpendMeter({
    run: () => {
      runs++
      return Promise.resolve({ ok: false, reason: 'timeout' })
    },
    random: () => 0.99, // the first run is far off: only an open can start it now
  })
  return { meter, runs: () => runs }
}

test(
  'a signed history request from the app asks the meter once; an unsigned one does not',
  async () => {
    h = await startHarness()
    const usage = h.bridge.ctx.usage
    expect(usage).toBeDefined()
    const m = meterThatCounts()
    usage?.attachSpend(m.meter)
    const bad = h.app.send({ type: 'history.request', request_id: newUlid(), thread_id: 'general', limit: 10 }) // unsigned: refused
    await h.relay.expectFrame('error', (f) => f.ref === bad.id, { direction: 'from_bridge' })
    expect(m.runs()).toBe(0)
    const page = (rid: string) =>
      h?.relay.expectFrame('history.page', (f) => f.request_id === rid, { answerTo: rid, direction: 'from_bridge' })
    const first = await h.app.sendHistoryRequest('general', { limit: 10 })
    await page(first.request_id as string)
    await eventually(() => expect(m.runs()).toBe(1))
    const second = await h.app.sendHistoryRequest('general', { limit: 10 })
    await page(second.request_id as string)
    expect(m.runs()).toBe(1) // a failed run backs off: a second open does not start another
  },
  t(30_000),
) // a real bridge starts first; slow on a loaded machine
