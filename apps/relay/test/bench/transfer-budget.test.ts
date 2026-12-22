// CI gate: reconnect, catch-up, thread-open and busy-turn traffic to an app stays under a byte budget (issue #1736).
// Each scenario also asserts WHAT arrived, so a relay that sends nothing cannot pass on a ceiling alone.
import { newId, QUIET_LINES_FEATURE } from '@talos-app/protocol'
import { type FakeApp, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { TRANSFER_BUDGETS, type TransferRun, transferBudgetViolations } from './transfer-budget.ts'

let r: RealRelay | null = null
afterEach(async () => {
  await r?.stop()
  r = null
})

const WAIT = t(15_000)

/** What the app received after frame index `from`. */
function received(app: FakeApp, from: number, scenario: string): TransferRun {
  const ins = app.rec.frames.slice(from).filter((f) => f.direction === 'in')
  return { scenario, bytes: ins.reduce((n, f) => n + Buffer.byteLength(f.text), 0), frames: ins.length }
}
const countOf = (app: FakeApp, type: string, from = 0) =>
  app.rec.frames.slice(from).filter((f) => f.direction === 'in' && f.raw.type === type).length

/** A short window with no new traffic expected, so a late extra frame is counted too. */
const quiet = () => new Promise((res) => setTimeout(res, t(300))) // timing-ok: negative window, scaled

async function world() {
  r = await startRealRelay()
  const owner = await r.owner()
  const bridge = await r.bridge().connect()
  return { owner, bridge, relay: r }
}

/** An app that has seen everything up to now goes away; `n` messages arrive; it reconnects and follows every catch-up page. */
async function reconnectAfter(scenario: string, n: number): Promise<TransferRun> {
  const { owner, bridge, relay } = await world()
  const app = relay.app(owner)
  await app.connect()
  bridge.reply('general', 'first')
  await app.expectFrame('reply')
  const watcher = relay.app(owner)
  await watcher.connect()
  await app.close()
  for (let i = 0; i < n; i++) bridge.reply('general', `message ${i}`)
  await waitFor(() => countOf(watcher, 'reply') >= n, WAIT, `${n} replies stored`)
  const start = app.rec.length
  await app.connect()
  let replayed = 0
  if (n > 0) {
    let page = await app.expectFrame('catchup.batch', () => true, { since: start })
    replayed += page.frames.filter((f) => (f as { type: string }).type === 'reply').length
    while (page.more) {
      const before = app.rec.length
      app.send({ type: 'catchup.request', since_seq: page.to_seq })
      const cursor = page.to_seq
      page = await app.expectFrame('catchup.batch', (f) => f.from_seq === cursor + 1, { since: before })
      replayed += page.frames.filter((f) => (f as { type: string }).type === 'reply').length
    }
  }
  await quiet()
  expect(countOf(app, 'ready', start)).toBe(1)
  expect(replayed).toBe(n)
  if (n === 0) expect(countOf(app, 'catchup.batch', start)).toBe(0)
  return received(app, start, scenario)
}

describe('transfer byte budgets', () => {
  it(
    'stays within budget',
    async () => {
      const runs: TransferRun[] = []
      runs.push(await reconnectAfter('idle-reconnect', 0))
      await r?.stop()
      runs.push(await reconnectAfter('reconnect-after-10', 10))
      await r?.stop()
      runs.push(await reconnectAfter('reconnect-after-500', 500))
      await r?.stop()

      // Thread open: a signed history read for the newest 50 of 60 messages.
      {
        const { owner, bridge, relay } = await world()
        const watcher = relay.app(owner)
        await watcher.connect()
        for (let i = 0; i < 60; i++) bridge.reply('general', `message ${i}`)
        await waitFor(() => countOf(watcher, 'reply') >= 60, WAIT, '60 replies stored')
        const app = relay.app(owner)
        await app.connect()
        await quiet()
        const start = app.rec.length
        await app.sendHistoryRequest('general', { limit: 50 })
        const page = await app.expectFrame('history.page', () => true, { since: start })
        expect(page.messages).toHaveLength(50)
        expect(page.has_more).toBe(true)
        runs.push(received(app, start, 'thread-open-50'))
        await r?.stop()
      }

      // A busy turn: 20 status frames.
      {
        const { owner, bridge, relay } = await world()
        const app = relay.app(owner)
        await app.connect()
        const start = app.rec.length
        for (let i = 0; i < 20; i++)
          bridge.send({
            type: 'status',
            thread_id: 'general',
            state: i % 2 ? 'working' : 'idle',
            label: `step ${i}`,
            since: new Date(Date.UTC(2026, 11, 21, 0, 0, i)).toISOString(),
          })
        await waitFor(() => countOf(app, 'status', start) >= 20, WAIT, '20 status frames')
        await quiet()
        expect(countOf(app, 'status', start)).toBe(20)
        runs.push(received(app, start, 'busy-turn-status'))
        await r?.stop()
      }

      // A quiet session's pane lines: 20 `quiet.lines` frames to an app that listed the feature.
      {
        const { owner, bridge, relay } = await world()
        const app = relay.app(owner, { features: [QUIET_LINES_FEATURE] })
        await app.connect()
        const start = app.rec.length
        for (let i = 0; i < 20; i++)
          bridge.send({
            type: 'quiet.lines',
            message_id: newId('m'),
            thread_id: 'general',
            lines: ['Reading the file', `Running the tests ${i}`, 'Waiting on the build'],
          })
        await waitFor(() => countOf(app, 'quiet.lines', start) >= 20, WAIT, '20 quiet.lines frames')
        await quiet()
        expect(countOf(app, 'quiet.lines', start)).toBe(20)
        runs.push(received(app, start, 'busy-turn-quiet-lines'))
      }

      expect(transferBudgetViolations(runs, TRANSFER_BUDGETS)).toEqual([])
    },
    t(120_000),
  )

  it('reports a run that is over budget or has none', () => {
    const runs = [
      { scenario: 'a', bytes: 101, frames: 1 },
      { scenario: 'b', bytes: 5, frames: 1 },
      { scenario: 'c', bytes: 1, frames: 1 },
    ]
    const v = transferBudgetViolations(runs, { a: 100, b: 5 })
    expect(v).toHaveLength(2)
    expect(v[0]).toContain('a: 101 B over its 100 B budget')
    expect(v[1]).toContain('c: no byte budget')
  })
})
