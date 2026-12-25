// WP-S1 acceptance: the four agent tools and the instructions (S6.1, S6.2).
import { afterEach, describe, expect, test } from 'bun:test'
import { actCertAppOnly, type CardT, ScheduleCardPayload } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { runNowRefusal } from '../../src/schedules/service-frames.ts'
import { CARD_RELAY } from '../helpers.ts'
import { draft, longTimeouts, type SchedHarness, sleep, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const create = (extra: Record<string, unknown> = {}) => ({
  op: 'create',
  thread_id: 'general',
  reason: 'The owner asked for a nightly sync.',
  name: 'Nightly Sync',
  when: { type: 'weekdays', time: '22:00' },
  prompt: 'Sync the notes folder.\n',
  ...extra,
})

async function proposed(x: SchedHarness, args: Record<string, unknown>) {
  const res = await x.bridge.callTool('schedule_propose', args)
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26}) pending, expires (\S+)$/.exec(res.content[0]?.text ?? '')?.[1]
  expect(id).toBeDefined()
  const cc = await x.app.expectFrame('card.create', (c) => c.card.id === id, { direction: 'in' })
  return { card: cc.card as CardT, payload: ScheduleCardPayload.parse(cc.card.payload) }
}

describe('schedule_propose', () => {
  test('create: a kind:schedule card, proposed by the agent, high risk; the registry is never written', async () => {
    h = await startSched()
    const { card, payload } = await proposed(h, create())
    expect(card.kind).toBe('schedule')
    expect(card.risk).toBe('high')
    expect(card.allow_edit).toBe(false)
    expect(payload.proposed_by).toBe('agent')
    expect(payload.change.op === 'create' && payload.change.draft.id).toBe('nightly-sync') // slugged from the name
    expect(payload.change.op === 'create' && payload.change.draft.runner).toBe('session') // the default
    expect(payload.change.op === 'create' && payload.change.draft.enabled).toBe(true)
    expect(card.destination.find((d) => d.label === 'Proposed by')?.value).not.toBe('your form')
    expect(card.summary).toBe('The owner asked for a nightly sync.')
    expect(h.bridge.ctx.ledger.get(card.id)?.actor).toBe('bridge')
    expect(h.jobs()).toEqual([])
  })

  test('update fills base_etag from the live job and shows a prompt diff; delete needs only the id', async () => {
    h = await startSched({ jobs: [draft()] })
    const etag = h.jobs()[0]?.etag
    const up = await proposed(h, {
      op: 'update',
      thread_id: 'general',
      reason: 'Make it shorter.',
      id: 'daily-digest',
      prompt: 'Summarise yesterday in one line.\n',
    })
    expect(up.payload.change.op === 'update' && up.payload.change.base_etag).toBe(etag as string)
    expect(up.card.body).toContain('+Summarise yesterday in one line.')
    const del = await proposed(h, { op: 'delete', thread_id: 'general', reason: 'Not needed.', id: 'daily-digest' })
    expect(del.payload.change.op === 'delete' && del.payload.change.base_etag).toBe(etag as string)
    expect(del.payload.expected_etag).toBeNull()
  })

  test('validation errors come back verbatim, with field paths, and no card is minted', async () => {
    h = await startSched()
    const bad = await h.bridge.callTool('schedule_propose', create({ permissions: 'restricted', runner: 'session' }))
    expect(bad.isError).toBe(true)
    expect(bad.content[0]?.text).toMatch(/runner|permissions/)
    const badWhen = await h.bridge.callTool('schedule_propose', create({ when: { type: 'daily', time: '25:99' } }))
    expect(badWhen.isError).toBe(true)
    expect(badWhen.content[0]?.text).toContain('when')
    const noName = await h.bridge.callTool('schedule_propose', create({ name: undefined }))
    expect(noName.isError).toBe(true)
    expect(h.app.rec.frames.some((r) => r.direction === 'in' && r.raw.type === 'card.create')).toBe(false)
  })

  test('at most 10 proposals an hour', async () => {
    h = await startSched()
    for (let i = 0; i < 10; i++) {
      const r = await h.bridge.callTool('schedule_propose', create({ name: `Job ${i}`, id: `job-${i}` }))
      expect(r.isError, r.content[0]?.text).toBeFalsy()
    }
    const r = await h.bridge.callTool('schedule_propose', create({ name: 'Job 11', id: 'job-11' }))
    expect(r.isError).toBe(true)
    expect(r.content[0]?.text).toContain('10 proposals an hour')
    await h.advance(61 * 60_000)
    const later = await h.bridge.callTool('schedule_propose', create({ name: 'Job 12', id: 'job-12' }))
    expect(later.isError, later.content[0]?.text).toBeFalsy()
  })

  test("with Chronos's own timers still armed (session_runner hook) there are no proposals", async () => {
    h = await startSched({ sessionRunner: 'hook', approvalRequired: false })
    const r = await h.bridge.callTool('schedule_propose', create())
    expect(r.isError).toBe(true)
    expect(r.content[0]?.text).toContain('talos-app schedules adopt')
  })
})

describe('schedule_run_start / schedule_run_done', () => {
  test('an unknown run id is a SKIP / not yours, never a claim', async () => {
    h = await startSched({ jobs: [draft()] })
    const s = await h.bridge.callTool('schedule_run_start', { run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4V6' })
    expect(s.isError).toBe(true)
    expect(s.content[0]?.text).toContain('unknown run')
    const d = await h.bridge.callTool('schedule_run_done', {
      run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4V6',
      ok: true,
      summary: 'x',
    })
    expect(d.content[0]?.text).toMatch(/^not yours:/)
  })
})

describe('schedule_run_now', () => {
  const job = draft().id as string
  const lastCard = async (x: SchedHarness) => {
    await sleep(t(100))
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
    await sleep(t(300))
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

  test('a changed job that is off or not due today is refused before any card', () => {
    const changed = { today: 'not_due', changed_outside: true, permissions: 'auto', kind: 'claude', meta: {} }
    expect(runNowRefusal.call({} as never, changed as never, 'default')).toMatchObject({ ok: false, code: 'held' })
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
