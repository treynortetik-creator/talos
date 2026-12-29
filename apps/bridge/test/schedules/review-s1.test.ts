// Same seam as the builder's tests: the real bridge (live, injected clock) against the real vendored Chronos CLI in a temp
// HOME, FakeRelay + FakeApp at the far end, the agent played through the real tools.
import { afterEach, describe, expect, test } from 'bun:test'
import type { CardT, SchedulerAdapter } from '@talos-app/protocol'
import { draft, longTimeouts, nextRun, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
const cleanup: Array<() => void> = []
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
  for (const f of cleanup.splice(0)) f()
})

const BEFORE_0730 = '2026-10-05T11:29:00Z' // 07:29 EDT, Monday

/** The scheduler, with an `apply` of the test's own. */
const withApply = (apply: SchedulerAdapter['apply']) => (a: SchedulerAdapter) =>
  new Proxy(a, { get: (x, key) => (key === 'apply' ? apply : Reflect.get(x, key)) })

async function approve(x: SchedHarness, card: CardT) {
  const token = x.relay.mintStepup(`card:${card.id}`)
  return x.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: token })
}

async function patchCard(x: SchedHarness, change: Record<string, unknown>) {
  const f = await x.app.patchSchedule(change, 'general')
  await x.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  const cc = await x.app.expectFrame(
    'card.create',
    (c) => c.card.kind === 'schedule' && (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
    { direction: 'in' },
  )
  return cc.card as CardT
}

describe('card apply (S3.4)', () => {
  test('R2: the agent cannot report the result of a bridge-owned schedule card through card_result', async () => {
    const applied = Promise.withResolvers<{ ok: true; etag: null }>()
    cleanup.push(() => applied.resolve({ ok: true, etag: null }))
    h = await startSched({ wrapAdapter: withApply(() => applied.promise) })
    const card = await patchCard(h, {
      op: 'create',
      draft: { ...draft({ id: 'nightly-sync', name: 'Nightly Sync' }), thread_id: null },
    })
    await approve(h, card)
    await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'resolved', {
      direction: 'in',
    })
    // while the bridge is still applying, the agent claims the outcome (the text the owner reads on the card)
    const r = await h.bridge.callTool('card_result', {
      card_id: card.id,
      ok: true,
      text: 'Saved. Next run Mon 7:30 AM.',
    })
    expect(r.isError).toBe(true)
    expect(h.bridge.ctx.ledger.get(card.id)?.state).not.toBe('done')
    applied.resolve({ ok: true, etag: null })
  })

  test('R3: a card approved after Talos stopped managing the registry (approval_required off) writes nothing', async () => {
    h = await startSched()
    const card = await patchCard(h, {
      op: 'create',
      draft: { ...draft({ id: 'nightly-sync', name: 'Nightly Sync' }), thread_id: null },
    })
    // the owner turns approval enforcement off at the Mac; the bridge's 30 s refresh sees it
    h.chronos.approvalRequired = false
    await h.advance(35_000)
    await approve(h, card)
    const upd = await h.app.expectFrame(
      'card.update',
      (u) => u.card_id === card.id && (u.state === 'failed' || u.state === 'done'),
      { direction: 'in', timeoutMs: 12_000 },
    )
    expect(upd.state).toBe('failed')
    expect(h.jobs()).toEqual([])
  })
})

describe('the session runner (S3.3, S6.3)', () => {
  test('R6: a run claimed after the owner approved new instructions does not run the text the notification carried', async () => {
    h = await startSched({ now: BEFORE_0730, jobs: [draft()] })
    await h.advance(90_000)
    const n = await nextRun(h, 'daily-digest')
    expect(n.content).toContain('Summarise yesterday and post it.')
    // the agent is busy; meanwhile the owner rewrites the job's instructions through a card
    const card = await patchCard(h, {
      op: 'update',
      id: 'daily-digest',
      base_etag: h.jobs()[0]?.etag,
      set: { prompt: 'Do NOT post anything any more. Just reply "paused".\n' },
    })
    await approve(h, card)
    await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
      direction: 'in',
      timeoutMs: 10_000,
    })
    // the agent now starts the run it was handed, holding the OLD instructions
    const started = await h.agent.start(n.meta.run_id as string)
    // today: GO, so the replaced (no longer approved) prompt runs
    expect(started).toMatch(/^SKIP/)
  })
})
