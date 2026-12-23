// P1 "never miss a card or a reply" (owner calls O2, O7, O21), on the REAL relay (hub, store, CorePush, the two new timers)
// with an injected fake clock and a recording push transport. Nothing here fakes the thing under test: the bridge side is
// a FakeBridge speaking the real wire, the clock is the one the relay's timers use.
//
//   O2   card_expiring: one reminder about an hour before a card dies, only for cards that had 2 h or more, never twice,
//        not across a relay restart, held by the quiet window, the master switch and a thread set to off.
//   O7   quiet_summary: what the quiet window held back, as counts, once, when it ends.
//   O21  the badge in each push = open cards + unread, archived and notify-off threads left out.
import { type AgentConfigT, composeDialogCard, newId } from '@talos-app/protocol'
import { type FakeBridge, type FakeClock, fakeClock, sleep, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardReminder } from '../../src/core/card-reminder.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { readQuietHeld } from '../../src/core/quiet-summary.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { advance, asleep, kit } from '../core/helpers.ts'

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

async function relayOn(clock: FakeClock, extra: Parameters<typeof startTestRelay>[0] = {}) {
  const r = await startTestRelay({ clock, ...extra })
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
const reminders = (r: TestRelay) => sent(r).filter((s) => /expires soon/.test(s.payload.notification.body))
const summaries = (r: TestRelay) =>
  sent(r).filter((s) => s.payload.talos.kind === 'digest' && !s.payload.notification.body.startsWith('Overnight'))
const replyPushes = (r: TestRelay) => sent(r).filter((s) => s.payload.talos.kind === 'reply')
const everything = (r: TestRelay) => JSON.stringify(sent(r).map((s) => s.payload))

/**
 * Counts the card reminder's looks that did their work (one that starts while the last still runs returns at once, uncounted).
 * Set before the relay starts, so it wraps the runtime's reminder; vi.restoreAllMocks in afterEach takes it off.
 */
function countReminderLooks() {
  const done = { n: 0 }
  const real = CardReminder.prototype.tick
  vi.spyOn(CardReminder.prototype, 'tick').mockImplementation(async function (this: CardReminder) {
    const ran = !(this as unknown as { busy: boolean }).busy
    await real.call(this)
    if (ran) done.n++
  })
  return done
}

/** Wake at `t` and wait for the reminder timer's look to finish. */
async function lookAt(c: FakeClock, looks: { n: number }, t: number) {
  const before = looks.n
  c.jump(t - c.now())
  await waitFor(() => looks.n > before, 10_000, 'the reminder look')
}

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
const quietReply = async (
  r: TestRelay,
  b: FakeBridge,
  threadId: string,
  n = 1,
  extra: Record<string, unknown> = {},
) => {
  const before = r.runtime.store.maxSeq()
  for (let i = 0; i < n; i++) b.reply(threadId, `private words ${i}`, extra)
  await waitFor(() => r.runtime.store.maxSeq() >= before + n, 3000, 'replies stored')
  await sleep(30)
}

// ---------------------------------------------------------------------------------------------------------------------
describe('O2: card_expiring, one reminder about an hour before a card dies', () => {
  it('reminds an ordinary day-long card without reminding a dialog question', async () => {
    const looks = countReminderLooks()
    const c = fakeClock(utc5('09:00'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    const start = c.now()
    const dialog = composeDialogCard({
      card_id: newId('c'),
      thread_id: 'general',
      thread_name: 'General',
      now: start,
      dialog: {
        id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
        kind: 'agent_question',
        subject: 'Which approach?',
        options: ['Simple', 'Detailed'],
        cursor: 0,
        seen_at: new Date(start).toISOString(),
        expires_at: new Date(start + 24 * HOUR).toISOString(),
      },
    })
    if (!dialog) throw new Error('expected a valid dialog card')
    b.send({ type: 'card.create', card: dialog })
    await waitFor(() => r.runtime.store.getCard(dialog.id) !== null, 3000, 'dialog card stored')
    const ordinary = await card(r, b, c, 24 * HOUR)
    await gone(r, b)

    await lookAt(c, looks, start + 23 * HOUR + 30 * 60_000)
    expect(reminders(r).map((entry) => entry.payload.notification.navigate)).toEqual([`/card/${ordinary.id}`])
  })

  it('a 24 h card gets exactly one reminder inside its last hour, with fixed text and no card title', async () => {
    const looks = countReminderLooks()
    const c = fakeClock(utc5('09:00'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    const start = c.now()
    const made = await card(r, b, c, 24 * HOUR)
    await gone(r, b)
    expect(reminders(r)).toHaveLength(0)
    await lookAt(c, looks, start + 23 * HOUR - 60_000) // 61 min left
    expect(reminders(r)).toHaveLength(0)
    await lookAt(c, looks, start + 23 * HOUR) // exactly one hour left
    await waitFor(() => reminders(r).length === 1, 3000, 'the reminder')
    const p = reminders(r)[0]?.payload
    expect(p?.notification.body).toBe('A card in General expires soon')
    expect(p?.talos).toMatchObject({ kind: 'card', thread_id: 'general', card_id: made.id })
    expect(p?.notification.navigate).toBe(`/card/${made.id}`)
    expect(JSON.stringify(p)).not.toContain('SECRET-TITLE')
    // it was sent in the hour before expiry, not at once
    await lookAt(c, looks, start + 23 * HOUR + 50 * 60_000)
    expect(reminders(r)).toHaveLength(1) // once
    expect(r.runtime.store.getState(`card_reminded:${made.id}`)).toBe('sent')
  })

  it('a relay restart repeats nothing, and still reminds a card it had not reminded yet', async () => {
    const c = fakeClock(utc5('08:00'))
    const a = await relayOn(c)
    const b = await bridgeFor(a)
    await applyConfig(a, b)
    const made = await card(a, b, c, 24 * HOUR)
    const late = await card(a, b, c, 24 * HOUR, { title: 'Second card' })
    await gone(a, b)
    await asleep(c, 22 * HOUR + 30 * 60_000) // 06:30: both have 90 min left
    expect(reminders(a)).toHaveLength(0)
    // reminded once...
    await advance(c, 45 * 60_000, 5 * 60_000) // 07:15
    await waitFor(() => reminders(a).length === 2, 3000, 'both reminded')
    // ...then the relay restarts on the same volume
    const dir = a.dir
    const key = a.bridgeKey
    await a.stopKeepData()
    relays.splice(relays.indexOf(a), 1)
    const c2 = fakeClock(new Date(c.now()).toISOString())
    const r2 = await relayOn(c2, { dir, bridgeKey: key })
    expect(r2.runtime.store.getState(`card_reminded:${made.id}`)).toBe('sent')
    expect(r2.runtime.store.getState(`card_reminded:${late.id}`)).toBe('sent')
    await advance(c2, 30 * 60_000, 5 * 60_000)
    await sleep(60)
    expect(reminders(r2)).toHaveLength(0) // the new relay sent nothing
  })

  it('a card decided before the hour is not reminded, and its flag does not linger', async () => {
    const looks = countReminderLooks()
    const c = fakeClock(utc5('08:00'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    const start = c.now()
    const made = await card(r, b, c, 24 * HOUR)
    await gone(r, b)
    r.runtime.store.setState(`card_reminded:${made.id}`, 'try:1') // a stale flag of the card
    r.runtime.store.setCardState(made.id, { state: 'resolved' })
    await lookAt(c, looks, start + 23 * HOUR + 30 * 60_000)
    expect(reminders(r)).toHaveLength(0)
    expect(r.runtime.store.stateKeys('card_reminded:')).toEqual([]) // swept with the card
  })

  it('the quiet window holds it (quiet is not broken for a near-expiry card) and it is not sent late', async () => {
    const looks = countReminderLooks()
    const c = fakeClock(utc5('22:30'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    // made during quiet, dies at 03:30 (in quiet too): the reminder is due 02:30
    const made = await card(r, b, c, 5 * HOUR)
    await gone(r, b)
    const start = c.now()
    await lookAt(c, looks, start + 4 * HOUR + 30 * 60_000) // 03:00, due and still quiet
    expect(reminders(r)).toHaveLength(0)
    await lookAt(c, looks, start + 8 * HOUR) // 06:30, past its expiry
    expect(reminders(r)).toHaveLength(0)
    expect(r.runtime.store.getState(`card_reminded:${made.id}`)).toBeNull()
  })

  it('a card that dies inside the quiet window is reminded BEFORE the window starts, once, never in the dark', async () => {
    // Made at 23:30 (quiet) for a day: it dies at 23:30 tomorrow, which is quiet too, so the hour before is quiet. The
    // reminder has to go out before 22:00 tomorrow, while the owner can still hear it.
    const c = fakeClock(utc5('23:30'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    const made = await card(r, b, c, 24 * HOUR)
    await gone(r, b)
    await asleep(c, 22 * HOUR - 30 * 60_000, HOUR, 10 * 60_000) // 21:00 next day: still too early
    expect(reminders(r)).toHaveLength(0)
    await advance(c, 53 * 60_000, 2 * 60_000) // 21:53, seven minutes before quiet starts
    await waitFor(() => reminders(r).length === 1, 3000, 'the reminder before quiet')
    expect(reminders(r)[0]?.payload.talos).toMatchObject({ kind: 'card', card_id: made.id })
    await advance(c, 2 * HOUR + 30 * 60_000, 10 * 60_000) // past its death, deep in quiet
    await sleep(40)
    expect(reminders(r)).toHaveLength(1) // exactly once
    expect(r.runtime.store.getState(`card_reminded:${made.id}`)).toBeNull() // swept with the dead card, no leftover
  })

  it('the master switch and a thread set to off hold it; a thread set to needs-you-only still gets it', async () => {
    for (const [label, over, expected] of [
      ['master off', { notifications: { master: false, show_thread_names: 'fixed_only' as const } }, 0],
      ['thread off', { threads: [thread('general', { notify: 'off', order: 0 })] }, 0],
      ['needs you only', { threads: [thread('general', { notify: 'needs_you', order: 0 })] }, 1],
    ] as const) {
      const looks = countReminderLooks()
      const c = fakeClock(utc5('08:00'))
      const r = await relayOn(c)
      const b = await bridgeFor(r)
      await applyConfig(r, b, over as Partial<AgentConfigT>)
      const start = c.now()
      await card(r, b, c, 24 * HOUR)
      await gone(r, b)
      await lookAt(c, looks, start + 23 * HOUR + 15 * 60_000)
      expect(reminders(r), label).toHaveLength(expected)
      vi.restoreAllMocks()
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('O7: one wake-up summary after the quiet window', () => {
  it('3 replies and a waiting card during quiet: nothing then, ONE summary at 06:00, never again', async () => {
    const c = fakeClock(utc5('22:30'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    await quietReply(r, b, 'general', 3)
    await card(r, b, c, 24 * HOUR)
    await sleep(30)
    expect(sent(r)).toHaveLength(0) // quiet held the replies and the card
    expect(readQuietHeld(r.runtime.store)).toMatchObject({ replies: 3 })
    await gone(r, b)
    c.jump(7 * HOUR) // 05:30, still quiet
    expect(summaries(r)).toHaveLength(0)
    await advance(c, 45 * 60_000, 5 * 60_000) // 06:15
    await waitFor(
      () => summaries(r).length === 1 && readQuietHeld(r.runtime.store).replies === 0,
      3000,
      'the summary is sent and settled',
    )
    const p = summaries(r)[0]?.payload
    expect(p?.notification.body).toBe('3 replies, 1 card waiting')
    expect(everything(r)).not.toContain('private words')
    expect(everything(r)).not.toContain('SECRET-TITLE')
    expect(readQuietHeld(r.runtime.store)).toEqual({ replies: 0, by: {}, cards: [], tries: 0 })
    c.jump(24 * HOUR)
    await sleep(40)
    expect(summaries(r)).toHaveLength(1) // no double send
  })

  it('a relay restart in the middle of the night keeps the counts and still sends exactly one summary', async () => {
    const c = fakeClock(utc5('22:30'))
    const a = await relayOn(c)
    const b = await bridgeFor(a)
    await applyConfig(a, b)
    await quietReply(a, b, 'general', 2)
    await gone(a, b)
    await advance(c, 3 * HOUR, 30 * 60_000) // 01:30
    const dir = a.dir
    const key = a.bridgeKey
    await a.stopKeepData()
    relays.splice(relays.indexOf(a), 1)
    const c2 = fakeClock(new Date(c.now()).toISOString())
    const r2 = await relayOn(c2, { dir, bridgeKey: key })
    expect(readQuietHeld(r2.runtime.store).replies).toBe(2)
    await advance(c2, 4 * HOUR + 45 * 60_000, 15 * 60_000) // 06:15
    await waitFor(() => summaries(r2).length === 1, 3000, 'the summary after the restart')
    expect(summaries(r2)[0]?.payload.notification.body).toBe('2 replies')
    // and a restart AFTER the summary sends nothing more
    const dir2 = r2.dir
    await r2.stopKeepData()
    relays.splice(relays.indexOf(r2), 1)
    const c3 = fakeClock(new Date(c2.now()).toISOString())
    const r3 = await relayOn(c3, { dir: dir2, bridgeKey: key })
    await advance(c3, 2 * HOUR, 10 * 60_000)
    await sleep(40)
    expect(summaries(r3)).toHaveLength(0)
  })

  it('removing the quiet window while things are held sends the summary at once instead of waiting for 06:00', async () => {
    const c = fakeClock(utc5('22:30'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    await quietReply(r, b, 'general', 1)
    await applyConfig(r, b, { quiet_window: null })
    c.advance(61_000)
    await waitFor(() => summaries(r).length === 1, 3000, 'summary after the window was removed')
    expect(summaries(r)[0]?.payload.notification.body).toBe('1 reply')
  })

  it('a thread set to off is not counted; a thread set to needs-you-only counts cards but not replies', async () => {
    const c = fakeClock(utc5('22:30'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b, {
      threads: [
        thread('general', { order: 0 }),
        thread('muted', { notify: 'off' }),
        thread('cardsonly', { notify: 'needs_you' }),
      ],
    })
    await quietReply(r, b, 'general', 1)
    await quietReply(r, b, 'muted', 3)
    await quietReply(r, b, 'cardsonly', 2)
    await card(r, b, c, 24 * HOUR, { thread_id: 'muted' })
    await card(r, b, c, 24 * HOUR, { thread_id: 'cardsonly' })
    await gone(r, b)
    c.jump(8 * HOUR)
    await waitFor(() => summaries(r).length === 1, 3000, 'the summary')
    expect(summaries(r)[0]?.payload.notification.body).toBe('1 reply, 1 card waiting')
  })

  it('a needs-you-only thread is told about the replies that ended waiting on the owner, and only those', async () => {
    const c = fakeClock(utc5('22:30'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b, { threads: [thread('general', { order: 0 }), thread('ops', { notify: 'needs_you' })] })
    await quietReply(r, b, 'ops', 2) // ordinary replies: this thread does not push them
    await quietReply(r, b, 'ops', 1, { outcome: 'needs_you' })
    expect(sent(r)).toHaveLength(0)
    expect(readQuietHeld(r.runtime.store)).toMatchObject({ replies: 1, by: { ops: 1 }, ny: { ops: 1 } })
    await gone(r, b)
    c.jump(8 * HOUR)
    await waitFor(() => summaries(r).length === 1, 3000, 'the summary')
    expect(summaries(r)[0]?.payload.notification.body).toBe('1 reply')
  })

  it('a card decided during the night is not "waiting"; with nothing else to say nothing is sent', async () => {
    const c = fakeClock(utc5('22:30'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b)
    const made = await card(r, b, c, 24 * HOUR)
    expect(readQuietHeld(r.runtime.store).cards).toEqual([made.id])
    r.runtime.store.setCardState(made.id, { state: 'resolved' })
    await gone(r, b)
    c.jump(8 * HOUR + 30 * 60_000)
    await sleep(40)
    expect(summaries(r)).toHaveLength(0)
    expect(readQuietHeld(r.runtime.store)).toEqual({ replies: 0, by: {}, cards: [], tries: 0 })
  })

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
    expect(summaries(r)[0]?.payload.notification.body).toBe('1 reply')
    expect(readQuietHeld(r.runtime.store)).toEqual({ replies: 0, by: {}, cards: [], tries: 0 })
  })

  it('a thread turned off, or to needs-you-only, during the night is not told about in the morning', async () => {
    for (const notify of ['off', 'needs_you'] as const) {
      const c = fakeClock(utc5('22:30'))
      const r = await relayOn(c)
      const b = await bridgeFor(r)
      await applyConfig(r, b)
      await quietReply(r, b, 'general', 2)
      await applyConfig(r, b, { threads: [thread('general', { notify, order: 0 })] })
      await gone(r, b)
      c.jump(8 * HOUR)
      await sleep(40)
      expect(summaries(r), notify).toHaveLength(0)
      expect(readQuietHeld(r.runtime.store), notify).toEqual({ replies: 0, by: {}, cards: [], tries: 0 })
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('O21: the badge in a push is open cards + unread, minus archived and notify-off threads', () => {
  it('counts both, in the push the relay really sends', async () => {
    const c = fakeClock(utc5('08:00'))
    const r = await relayOn(c)
    const b = await bridgeFor(r)
    await applyConfig(r, b, {
      quiet_window: null,
      threads: [thread('general', { order: 0 }), thread('muted', { notify: 'off' }), thread('old', { archived: true })],
    })
    await quietReply(r, b, 'muted', 5) // off: pushes nothing, counts nothing
    expect(sent(r)).toHaveLength(0)
    await quietReply(r, b, 'old', 4) // archived: still pushes (unchanged), but its unread counts nothing
    await waitFor(() => replyPushes(r).length === 4, 3000, 'pushes for the archived thread')
    expect(replyPushes(r).map((s) => s.payload.notification.app_badge)).toEqual([0, 0, 0, 0])
    await quietReply(r, b, 'general', 2)
    await waitFor(() => replyPushes(r).length === 6, 3000, 'reply pushes')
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

it('reminds a two-hour card when the Mac clock is five minutes fast', async () => {
  const c = fakeClock(utc5('09:00'))
  const r = await relayOn(c)
  const skew = 5 * 60_000
  const b = await kit(r).bridge({ autoReply: false, clockOffsetMs: skew }).connect()
  await applyConfig(r, b)
  const start = c.now()
  const made = await card(r, b, c, 2 * HOUR, {
    created_at: new Date(start + skew).toISOString(),
    expires_at: new Date(start + skew + 2 * HOUR).toISOString(),
  })
  expect(r.runtime.store.cardExpiresAt(made.id)).toBe(start + 2 * HOUR)
  await gone(r, b)
  await advance(c, 2 * HOUR, 5 * 60_000)
  expect(reminders(r).map((p) => p.payload.talos.card_id)).toEqual([made.id])
})

it('reminds a card before quiet hours when it expires exactly at wake-up', async () => {
  const c = fakeClock(utc5('21:30'))
  const r = await relayOn(c)
  const b = await bridgeFor(r)
  await applyConfig(r, b)
  const life = 8 * HOUR + 30 * 60_000
  const made = await card(r, b, c, life)
  await gone(r, b)
  await advance(c, life + 60_000, 5 * 60_000)
  expect(reminders(r).map((p) => p.payload.talos.card_id)).toEqual([made.id])
})
