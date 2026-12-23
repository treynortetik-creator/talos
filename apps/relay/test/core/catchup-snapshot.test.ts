// A device that was away for days gets the newest state in one frame, not every missed one (src/core/catchup-snapshot.ts).
import { CATCHUP_SNAPSHOT_FEATURE, newUlid } from '@talos-app/protocol'
import { type FakeBridge, t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

describe('back after a long absence', () => {
  let relay: TestRelay
  let bridge: FakeBridge
  beforeEach(async () => {
    relay = await startTestRelay()
    bridge = await kit(relay).bridge({ verifyOwner: false, autoReply: false }).connect()
  })
  afterEach(async () => {
    await relay.stop()
  })
  const stored = () => relay.runtime.store.maxSeq()
  const settle = async () => {
    const nonce = `n${Math.random().toString(36).slice(2, 10)}`
    bridge.send({ type: 'ping', nonce })
    await bridge.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in', timeoutMs: 15_000 })
  }
  const back = async (lastSeq: number, features = [CATCHUP_SNAPSHOT_FEATURE]) => {
    const app = kit(relay).app({ lastSeq, features })
    await app.connect()
    return app
  }

  const card = (title: string, thread_id = 'general', extra: Record<string, unknown> = {}) =>
    bridge.createCard({ thread_id, title, ...extra })
  const end = (c: { id: string }, reason?: string) =>
    bridge.send({ type: 'card.update', card_id: c.id, state: 'expired', ...(reason ? { reason } : {}) })
  /** Every frame the same device would have been paged, for what the snapshot must agree with. */
  const paged = async (since: number) => {
    const app = await back(since, [])
    for (let page = await app.expectFrame('catchup.batch'); page.more; ) {
      const from = page.to_seq
      app.send({ type: 'catchup.request', since_seq: from })
      page = await app.expectFrame('catchup.batch', (f) => f.from_seq === from + 1)
    }
    return app.rec.of('catchup.batch', 'in').flatMap((b) => b.frames) as Array<Record<string, unknown>>
  }

  it('gets one snapshot that agrees with a full replay for everything the device held', async () => {
    let seed = 7
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * n)
    }
    const threads = ['general', 'trips', 'calm']
    const at = () => threads[rnd(3)] as string
    const cards = Array.from({ length: 30 }, (_, i) => card(`Held ${i}`, at()))
    const views = Array.from({ length: 12 }, () => `av_${newUlid()}`)
    await settle()
    const since = stored()
    for (let i = 0; i < 700; i++) {
      const c = cards[rnd(cards.length)] as { id: string }
      const pick = rnd(6)
      if (pick === 0) cards.push(card(`New ${i}`, at()))
      else if (pick === 1) end(c, [undefined, 'expired', 'withdrawn'][rnd(3)])
      else if (pick === 2)
        bridge.send({
          type: 'app.update',
          view_id: views[rnd(views.length)],
          thread_id: 'general',
          state: ['superseded', 'closed', 'revoked'][rnd(3)],
        })
      else bridge.reply(at(), `line ${i}`)
    }
    await settle()
    const replay = await paged(since)
    const snap = await (await back(since)).expectFrame('catchup.snapshot')
    const states = new Map<unknown, unknown>()
    const viewStates = new Map<unknown, unknown>()
    for (const f of replay) {
      if (f.type === 'card.update') states.set(f.card_id, f.state)
      if (f.type === 'app.update') viewStates.set(f.view_id, f.state)
    }
    for (const c of cards.slice(0, 30)) {
      const now = snap.cards.find((x) => x.id === c.id)?.state
      expect([c.id, now ?? (snap.pending.includes(c.id as never) ? undefined : 'missing')]).toEqual([
        c.id,
        states.get(c.id),
      ])
    }
    expect(snap.to_seq).toBe(stored())
    expect([...snap.threads].sort()).toEqual([...threads].sort()) // the loop below is about all of them
    expect(new Map(snap.app_states.map((v) => [v.view_id, v.state]))).toEqual(viewStates)
    for (const thread of snap.threads) {
      const rows = snap.messages.filter((m) => m.thread_id === thread && m.text?.startsWith('line'))
      const said = replay.flatMap((f) => (f.type === 'reply' ? [f.message as { thread_id: string; text: string }] : []))
      expect(rows.map((m) => m.text)).toEqual(
        said
          .filter((m) => m.thread_id === thread)
          .slice(-rows.length)
          .map((m) => m.text),
      )
    }
  })
})
