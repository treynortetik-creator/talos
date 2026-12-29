// WP-S1 acceptance: the four agent tools and the instructions (S6.1, S6.2).
import { afterEach, describe, expect, test } from 'bun:test'
import { actCertAppOnly, type CardT } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { runNowRefusal } from '../../src/schedules/service-frames.ts'
import { CARD_RELAY } from '../helpers.ts'
import { draft, longTimeouts, relayRoundTrip, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

describe('schedule_run_now', () => {
  const job = draft().id as string
  const lastCard = async (x: SchedHarness) => {
    await relayRoundTrip(x)
    const sent = x.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
    return sent.at(-1)?.raw.card as CardT
  }
  const ask = async (x: SchedHarness) => {
    const r = await x.bridge.callTool('schedule_run_now', { job_id: job })
    expect(r.isError, r.content[0]?.text).toBeFalsy()
    return lastCard(x)
  }
  const tap = async (x: SchedHarness, card: CardT, action: 'primary' | 'kill') => {
    await x.app.resolveCard(card, action, card.payload_hash)
    // the ledger moves off 'pending' once the tap is taken; a start it caused is queued, and idle() waits for it
    await waitFor(() => x.bridge.ctx.ledger.get(card.id)?.state !== 'pending', t(5000), 'the tap')
    await x.bridge.ctx.schedules?.idle()
  }
  const runs = (x: SchedHarness) => x.notesOf('schedule_run').length

  test('nothing starts unanswered or refused, Not now holds ten minutes, a tap on Run starts it once', async () => {
    h = await startSched({ jobs: [draft()], relay: CARD_RELAY })
    const first = await ask(h)
    expect(runs(h)).toBe(0)
    await tap(h, first, 'kill')
    expect(runs(h)).toBe(0)
    expect((await h.bridge.callTool('schedule_run_now', { job_id: job })).content[0]?.text).toContain('not now')
    await h.advance(10 * 60_000)
    const card = await ask(h)
    expect(actCertAppOnly(card as never)).toBe(true) // no notification button answers it
    await tap(h, card, 'primary')
    await tap(h, card, 'primary')
    expect(runs(h)).toBe(1)
  })

  test('a job put on hold between card and tap is not started', async () => {
    h = await startSched({ jobs: [draft()], relay: CARD_RELAY })
    const card = await ask(h)
    h.chronos.editPromptOutside(job, 'Something else.\n')
    await tap(h, card, 'primary')
    expect(runs(h)).toBe(0)
  })

  test("the agent's card call with run_now is refused", async () => {
    h = await startSched({ jobs: [draft()], relay: CARD_RELAY })
    const res = await h.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'generic',
      title: 'Run Daily Digest now?',
      body: 'x',
      kill_label: 'Not now',
      origin: 'chat',
      payload: { v: 1, run_now: { job_id: job, etag: 'x' } },
    })
    expect(res.content[0]?.text).toContain('reserved')
  })

  test('a restricted job in the live session (the scheduler saves none) is refused before any card', () => {
    const stuck = { today: 'idle', permissions: 'restricted', kind: 'claude', runner: 'session', meta: {} }
    expect(runNowRefusal.call({} as never, stuck as never, 'default')).toMatchObject({
      ok: false,
      message: "That job can't run in the live session.",
    })
  })
})
