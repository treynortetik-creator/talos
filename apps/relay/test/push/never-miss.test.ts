import type { AgentConfigT } from '@talos-app/protocol'
import { type FakeBridge, type FakeClock, fakeClock, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reminderDueAt } from '../../src/core/card-reminder.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { HOLD_MS } from '../../src/core/late-cards.ts'
import { readQuietHeld } from '../../src/core/quiet-summary.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: 120_000 })

const SUB = { endpoint: 'https://push.example.com/send/never-miss', keys: { p256dh: 'a', auth: 'b' } }
const HOUR = 3_600_000
// A fixed UTC-5 zone (no DST), as a user in a no-DST zone would have it, with a quiet window of 22:00-06:00 local.
const QUIET = { start: '22:00', end: '06:00' }
/** UTC-5 wall time on 2026-10-30 (`day` 0) or a later day, as an ISO instant. */
const utc5 = (hhmm: string, day = 0) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number]
  return new Date(Date.UTC(2026, 9, 30 + day, h + 5, m)).toISOString()
}

const relays: TestRelay[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const r of relays.splice(0)) await r.stop().catch(() => undefined)
})

const thread = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  icon: '💬',
  kind: 'fixed' as const,
  order: 5,
  notify: 'all' as const,
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...over,
})

let revCounter = 1
const cfgOf = (over: Partial<AgentConfigT> = {}): AgentConfigT =>
  ({
    ...DEFAULT_AGENT_CONFIG,
    timezone: 'Etc/GMT+5',
    quiet_window: QUIET,
    ...over,
  }) as AgentConfigT

async function applyConfig(r: TestRelay, b: FakeBridge, over: Partial<AgentConfigT> = {}) {
  const rev = ++revCounter
  b.send({ type: 'config.sync', config: { ...cfgOf(over), rev }, rev })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === rev, 3000, `config rev ${rev}`)
}

async function relayOn(clock: FakeClock) {
  const r = await startTestRelay({ clock })
  relays.push(r)
  r.runtime.store.putSub(SUB)
  return r
}
const bridgeFor = (r: TestRelay) => kit(r).bridge({ autoReply: false }).connect()
const gone = async (r: TestRelay, b: FakeBridge) => {
  await b.close()
  await waitFor(() => !r.relay.services.bus.bridgeOnline(), 3000, 'relay sees the bridge gone')
}

type Sent = TestRelay['transport']['sent'][number]
const sent = (r: TestRelay): Sent[] => r.transport.sent
it('reminds an hour before expiry, or before quiet hours for an overnight deadline', () => {
  const cfg = cfgOf()
  const noon = Date.parse(utc5('12:00'))
  expect(reminderDueAt(noon, cfg)).toBe(noon - HOUR)
  const night = reminderDueAt(Date.parse(utc5('03:00', 1)), cfg)
  expect(night).toBeGreaterThan(Date.parse(utc5('21:00')))
  expect(night).toBeLessThan(Date.parse(utc5('22:00')))
})
const summaries = (r: TestRelay) => sent(r).filter((s) => s.payload.talos.kind === 'digest')
const replyPushes = (r: TestRelay) => sent(r).filter((s) => s.payload.talos.kind === 'reply')
/** A card for `general` that starts now (the fake clock's now) and lives `lifeMs`. */
async function card(r: TestRelay, b: FakeBridge, c: FakeClock, lifeMs: number, over: Record<string, unknown> = {}) {
  const made = b.createCard({
    thread_id: 'general',
    title: 'SECRET-TITLE send the contract',
    created_at: new Date(c.now()).toISOString(),
    expires_at: new Date(c.now() + lifeMs).toISOString(),
    ...over,
  })
  await waitFor(() => r.runtime.store.getCard(made.id) !== null, 3000, 'card stored')
  return made
}
const quietReply = async (r: TestRelay, b: FakeBridge, threadId: string, n = 1) => {
  const before = r.runtime.store.maxSeq()
  for (let i = 0; i < n; i++) b.reply(threadId, `private words ${i}`)
  await waitFor(() => r.runtime.store.maxSeq() >= before + n, 3000, 'replies stored')
}
it('replies the owner read before the window ended are not "waiting"; the ones still unread are', async () => {
  const c = fakeClock(utc5('22:30'))
  const r = await relayOn(c)
  const b = await bridgeFor(r)
  await applyConfig(r, b)
  await quietReply(r, b, 'general', 3)
  expect(readQuietHeld(r.runtime.store)).toMatchObject({ replies: 3, by: { general: 3 } })
  // read on another device: everything so far
  r.runtime.store.setRead('general', r.runtime.store.maxSeq())
  await quietReply(r, b, 'general', 1) // one more arrives after, still unread
  await gone(r, b)
  c.jump(8 * HOUR) // 06:30
  await waitFor(
    () => summaries(r).length === 1 && readQuietHeld(r.runtime.store).replies === 0,
    3000,
    'the summary is sent and settled',
  )
  expect(summaries(r)[0]?.payload.notification.body).toMatch(/^1\b/)
  expect(readQuietHeld(r.runtime.store)).toEqual({ replies: 0, by: {}, cards: [], tries: 0 })
})
describe('O21: the badge in a push is open cards + unread, minus archived and notify-off threads', () => {
  it('counts both, in the push the relay really sends', async () => {
    const c = fakeClock(utc5('08:00'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b, {
      quiet_window: null,
      threads: [thread('general', { order: 0 }), thread('muted', { notify: 'off' }), thread('old', { archived: true })],
    })
    await quietReply(r, b, 'muted') // off: pushes nothing, counts nothing
    expect(sent(r)).toHaveLength(0)
    await quietReply(r, b, 'old') // archived: still pushes (unchanged), but its unread counts nothing
    await waitFor(() => replyPushes(r).length === 1, 3000, 'pushes for the archived thread')
    expect(replyPushes(r).map((s) => s.payload.notification.app_badge)).toEqual([0])
    await quietReply(r, b, 'general', 2)
    await waitFor(() => replyPushes(r).length === 3, 3000, 'reply pushes')
    expect(replyPushes(r).at(-1)?.payload.notification.app_badge).toBe(2) // 2 unread
    await card(r, b, c, 24 * HOUR) // an open card on top
    await card(r, b, c, 24 * HOUR, { thread_id: 'muted' }) // a card in an off thread: not pushed, but it IS counted
    await card(r, b, c, 24 * HOUR, { thread_id: 'old' }) // a card in an archived thread: pushed, and counted
    await waitFor(() => sent(r).filter((s) => s.payload.talos.kind === 'card').length === 2, 3000, 'card pushes')
    const cardPushes = sent(r).filter((s) => s.payload.talos.kind === 'card')
    expect(cardPushes[0]?.payload.notification.app_badge).toBe(3) // 2 unread + the one card in General
    // A card waits on the owner whatever its thread says: the push that announces the archived thread's card must not
    // leave that card out of the number (at 0 the service worker would CLEAR the icon).
    expect(cardPushes[1]?.payload.notification.app_badge).toBe(5) // 2 unread + 3 open cards
  })
})

it('a late card that is still open rings once even if the Mac stops answering', async () => {
  const c = fakeClock(utc5('08:00'))
  const r = await relayOn(c)
  const b = await bridgeFor(r)
  await applyConfig(r, b)
  const send = b.send.bind(b)
  b.send = ((f: Parameters<typeof send>[0]) => (f.type === 'pong' ? undefined : send(f))) as typeof b.send
  const made = await card(r, b, c, 10 * HOUR, { created_at: new Date(c.now() - 25 * 60000).toISOString() })
  const alerts = () => sent(r).filter((s) => s.payload.talos.card_id === made.id)
  expect(alerts()).toHaveLength(0)
  c.advance(HOLD_MS)
  await waitFor(() => alerts().length === 1, 3000, 'card alert')
  c.jump(3 * 60000)
  expect(alerts()).toHaveLength(1)
})
it('a sign-in wait alone counts on the push badge', async () => {
  const c = fakeClock(utc5('08:00'))
  const r = await relayOn(c)
  const b = await bridgeFor(r)
  await applyConfig(r, b)
  const ago = (min: number) => new Date(c.now() - min * 60000).toISOString()
  b.send({
    type: 'workers.status',
    status: {
      supported: true,
      supervisor_online: true,
      threads: [{ thread_id: 'general', state: 'live', needs_you: { kind: 'sign in', since: ago(12) } }],
      governor: { state: 'ok' },
      at: ago(0),
    },
  })
  await waitFor(() => r.transport.sent.length > 0, 5000, 'the push')
  expect(r.transport.sent[0]?.payload.notification.app_badge).toBe(1)
})
