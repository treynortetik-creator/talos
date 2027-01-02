import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import {
  alwaysAllowedNow,
  markSpokenTurn,
  noteConversation,
  noteSpoken,
  spokenBlocksAsk,
  spokenThere,
  spokenTurns,
} from '../src/always-allow.ts'
import { Handsfree } from '../src/handsfree/service.ts'
import { noteOwnerDevice } from '../src/inbound-messages.ts'
import { queueMainInbound } from '../src/main-inbound.ts'
import { wakeMessageId } from '../src/notify.ts'
import { ThreadRouter } from '../src/router/router.ts'
import type { ScheduleService } from '../src/schedules/service.ts'
import { readInboundTool, workerStoreOf } from '../src/tools/read-inbound.ts'
import { keepMainReset, lookAtLimits } from '../src/wake-me/limit-reset.ts'
import { WakeMe } from '../src/wake-me/service.ts'
import type { HandoffRow } from '../src/worker/handoff.ts'
import { writeTrip } from './dedicated-trip.ts'
import { fakeCall, voiceHarness } from './handsfree-fake.ts'

test('hands-free keeps the key on the Mac, requires a tap and stops for cost', async () => {
  const f = fakeCall()
  const result = await f.start()
  expect([result.pass, (await f.ask({ action: 'start' }, 'another')).problem]).toEqual(['ek_trial', 'busy'])
  expect(JSON.stringify(result)).not.toContain('mac-only')
  f.spoken()
  expect(alwaysAllowedNow(f.ctx, 'email')).toBe(false)
  await f.ask({ action: 'chat', thread_id: 'elsewhere' })
  f.reply()
  expect(f.sent.join('')).not.toContain('Two lemons.')
  await f.ask({ action: 'offer', yes: true })
  f.event({ type: 'output_audio_buffer.stopped' })
  expect(f.sent.at(-1)).toContain('Two lemons.')
  expect((await f.ask({ action: 'next' })).news?.map((n) => n.type)).toEqual(['ready', 'offer', 'offer_done'])
  expect(await f.reconnect()).toBe(1)
  f.event({ type: 'response.done', response: { usage: { output_tokens: 1000000 } } })
  expect(f.sent.at(-1)).toContain('monthly')
  f.advance(10000)
  expect([(await f.ask({ action: 'next' })).problem, f.hungUp.length]).toEqual(['cap', 2])
})

test('spoken words and approvals: words in any chat count for every caller, typed or not', async () => {
  const f = fakeCall()
  await f.start()
  const asLead = { ...f.ctx, worker: { thread: 'lead' } } as typeof f.ctx
  noteSpoken(f.ctx, 'sub', 'm_sub') // a sub-chat, which its lead's session answers
  expect(alwaysAllowedNow(asLead, 'email')).toBe(false)
  const typed = { frame: { thread_id: 'sub', text: 'thanks', ts: '' }, owner: { ok: true }, raw: {}, receivedAt: 1 }
  noteOwnerDevice(f.ctx, typed as unknown as Parameters<typeof noteOwnerDevice>[1])
  expect(spokenBlocksAsk(f.ctx)).toBe(true)
  f.spoken() // and a task handed on to another chat's session
  expect(alwaysAllowedNow({ ...f.ctx, worker: { thread: 'elsewhere' } } as typeof f.ctx, 'email')).toBe(false)
})

test('a long wait is not cut off while the work goes on; replies are made into audio again once it has ended', async () => {
  const f = fakeCall()
  await f.start()
  f.spoken()
  f.event({ type: 'output_audio_buffer.stopped' })
  f.state.busy = true
  f.advance(301_000)
  expect(f.sent.at(-1)).toContain('Still working.')
  f.event({ type: 'output_audio_buffer.stopped' })
  f.reply('On it.')
  expect([f.sent.at(-1)?.includes('On it.'), spokenThere(f.ctx, 'general')]).toEqual([true, true]) // and for the next one
  f.event({ type: 'output_audio_buffer.stopped' })
  f.state.busy = false
  f.advance(301_000)
  expect([(await f.ask({ action: 'next' })).problem, spokenThere(f.ctx, 'general')]).toEqual(['silence', false])
})

test('whatever still runs, the microphone closes half an hour after the last spoken word, and that is said first', async () => {
  const f = fakeCall()
  await f.start()
  f.spoken()
  f.state.busy = true
  for (const late of [() => f.words('Wait.'), f.spoken, undefined]) {
    for (let i = 0; i < 6; i++) {
      for (const type of ['started', 'stopped']) f.event({ type: `input_audio_buffer.speech_${type}` }) // music
      f.words(['Go on.', ''][i] ?? ' ♪ ')
      f.event({ type: 'response.done' })
      f.event({ type: 'output_audio_buffer.stopped' })
      f.advance(i < 5 ? 301_000 : 289_000)
    }
    expect(f.sent.at(-1)).toContain('half an hour')
    f.event({ type: 'input_audio_buffer.speech_started' }) // someone speaks into it
    f.event({ type: 'output_audio_buffer.cleared' })
    late?.() // what was said, as the Mac hears it or as the page sends it
    f.advance(9000)
    expect((await f.ask({ action: 'next' })).problem).toBe(late ? undefined : 'unheard')
    if (late) await f.reconnect() // else the line itself is renewed after 55 minutes
  }
})

test('a card that comes during a long answer is announced at the end of a sentence, then the answer goes on', async () => {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday'].map(
    (d) => `On ${d} you have ${d.length} calls, and Dr. Lee ${'waits '.repeat(12)}at 3 p.m. there.`,
  )
  for (const cut of [false, true]) {
    const f = fakeCall()
    await f.start()
    f.spoken()
    if (cut) f.reply('On it.') // takes the place of the answer that the question waits for
    f.reply(days.join(' '))
    f.event({ type: 'output_audio_buffer.started' })
    // the voice knows all of it from the start, for "say that again"
    expect(f.sent.some((s) => !s.includes('"delivery"') && s.includes(days[3] as string))).toBe(true)
    f.reply('', 'card')
    const said = () =>
      f.sent
        .filter((s) => s.includes('"delivery"') && !s.includes('On it.'))
        .map((s) => [...days, 'your OK'].findIndex((d) => s.includes(d)))
    expect(said()).toEqual([0])
    for (let i = 0; i < (cut ? 2 : 6); i++) {
      f.event({ type: 'output_audio_buffer.stopped' })
      f.event({ type: 'output_audio_buffer.started' })
    }
    if (cut) f.event({ type: 'input_audio_buffer.speech_started' })
    f.event({ type: cut ? 'input_audio_buffer.speech_stopped' : 'output_audio_buffer.stopped' })
    f.advance(3000)
    expect(said()).toEqual(cut ? [0, 4, 1] : [0, 4, 1, 2, 3])
    f.event({ type: 'output_audio_buffer.stopped' })
    f.cards.set('c_1', { state: 'done' }) // the tap
    f.advance(4000)
    expect(f.sent.at(-1)).toContain('That is done.')
  }
})

test('a clock set back frees no budget; failed responses count, and the third ends the call', async () => {
  const f = fakeCall()
  await f.start()
  const failed = { type: 'response.done', response: { status: 'failed', usage: { output_tokens: 100000 } } }
  f.event(failed)
  f.clock.set(Date.parse('2026-09-30T12:00:00Z'))
  expect((await f.ask({ action: 'status' })).usd).toBeCloseTo(2.4)
  for (let i = 0; i < 2; i++) {
    await f.reconnect()
    f.event(failed)
  }
  expect((await f.ask({ action: 'next' })).problem).toBe('failed')
})

test('spoken words and approvals: always-allowed actions wait while talking and until what was asked is done', async () => {
  const f = fakeCall()
  const allowed = () => alwaysAllowedNow(f.ctx, 'email')
  const after = (ms: number) => [f.clock.advance(ms), allowed()].at(-1)
  await f.start()
  f.spoken()
  f.state.busy = true
  await f.ask({ action: 'stop' })
  expect(after(40 * 60_000)).toBe(false) // the turn still runs, 40 minutes after the last word
  f.voice.stop('shutdown')
  const again = new Handsfree(f.ctx) // as when the bridge restarts
  f.state.busy = false
  expect(after(30_000)).toBe(false) // a moment between two turns
  again.turns.passedOn({ dir: 'to_lead', lead: 'trip' } as HandoffRow)
  f.clock.advance(40_000)
  expect(spokenTurns(f.ctx)).toEqual(['trip']) // the job went to another session
  expect([after(60_000), spokenTurns(f.ctx), after(15 * 60_000)]).toEqual([false, [], true]) // 15 minutes after rest
  noteConversation(f.ctx, true) // left open by a bridge that stopped
  f.clock.set(f.clock.now() - 24 * 3600_000) // and a clock set back
  expect([allowed(), after(61_000), after(15 * 60_000), spokenBlocksAsk(f.ctx)]).toEqual([false, false, true, true])
})
test('a card that waits keeps what was asked aloud open, and so does the tap on it; an older card does not', async () => {
  const f = fakeCall()
  f.cards.set('c_old', { state: 'pending', created_at: new Date(f.clock.now() - 60_000).toISOString() })
  await f.start()
  f.spoken()
  await f.ask({ action: 'stop' })
  const allowed = (ms: number) => [f.clock.advance(ms), alwaysAllowedNow(f.ctx, 'email')].at(-1)
  const card = { state: 'pending', created_at: new Date(f.clock.now()).toISOString() }
  f.cards.set('c_2', card)
  expect(allowed(40 * 60_000)).toBe(false)
  const type = () => f.voice.turns.typed('general')
  type()
  card.state = 'resolved'
  expect(allowed(30_000)).toBe(false) // the turn after the tap is about to start
  f.state.busy = true
  type()
  expect(allowed(0)).toBe(false)
  f.state.busy = false
  type() // at rest, with nothing open: the next turn is about what was typed
  expect(allowed(0)).toBe(true)
  f.voice.turns.mark('general')
  expect([allowed(30_000), allowed(60_000), spokenTurns(f.ctx)]).toEqual([false, false, []]) // at rest: no mark
  expect([allowed(13 * 60_000), allowed(2 * 60_000)]).toEqual([false, true]) // 15 minutes after that
  f.spoken()
  type() // typed words take the mark, not the 15 minutes
  expect([spokenTurns(f.ctx), allowed(14 * 60_000), allowed(61_000)]).toEqual([[], false, true])
})

test('what was asked aloud keeps its mark over a long wait: a wake, a job given on, a timer of its own; typed work gets none', async () => {
  const f = fakeCall()
  const { turns } = f.voice
  const live = join(f.useHome(), 'run', 'main-sdk-live')
  const timers = (...at: number[]) =>
    writeFileSync(live, JSON.stringify({ timers: at.map((at) => ({ id: `t${at}`, at })) }))
  const [typed, own] = [f.clock.now() + 60 * 60_000, f.clock.now() + 90 * 60_000]
  const marked = (minutes = 0) => [f.clock.advance(minutes * 60_000, { replay: true }), spokenTurns(f.ctx)].at(-1)
  timers(typed)
  turns.carry('wk_typed', 'general')
  turns.mark('general')
  turns.carry('wk_1', 'general')
  turns.passedOn({ id: 'h_1', dir: 'to_lead', lead: 'trip', num: 1 } as HandoffRow)
  timers(typed, own)
  turns.typed('general')
  expect(marked(59)).toEqual([])
  turns.handed('wk_typed', 'general')
  expect(marked()).toEqual([])
  turns.handed('wk_1', 'general')
  expect([marked(), marked(20)]).toEqual([['general'], []])
  turns.passedOn({ id: 'h_2', dir: 'to_main', lead: 'trip', num: 1 } as HandoffRow)
  writeFileSync(live, '{}') // started again: it names its timers after its first turn
  expect([marked(), marked(5)]).toEqual([['general'], []])
  timers(typed, own)
  f.clock.set(own + 5 * 3600_000) // the Mac slept
  expect([marked(), f.allowed()]).toEqual([['general'], false])
})

test("a wake at the plan's limit carries what was asked aloud, also when the reset moves", async () => {
  const f = fakeCall()
  const home = f.useHome()
  const early: boolean[] = [] // the mark is there before the job is, so a crash in between keeps it
  const apply = async () => {
    const [wake] = svc.wakeMe.store.inState('creating')
    return { ok: early.push(f.voice.turns.carried(wakeMessageId(wake?.id ?? ''))) !== 2, message: '' }
  }
  const svc = {
    ctx: f.ctx,
    enqueue: (run: () => unknown) => run(),
    ensure: async () => ({ state: 'ready' }),
    managed: () => true,
    now: () => f.clock.now(),
    lastGood: { health: { tz: 'UTC' } },
    sidecar: { threadOf: () => undefined, forgetJob: () => {} },
    chronos: () => undefined,
    log: () => {},
    adapter: { detail: async () => null, validate: async () => ({ ok: true }), apply },
  } as unknown as ScheduleService
  Object.assign(svc, { wakeMe: new WakeMe(svc) })
  Object.assign(f.ctx, { schedules: svc, handsfree: f.voice })
  Object.assign(f.ctx.config.config, { auto_continue_at_limit: true })
  const resets = (hours: number) => keepMainReset(home, new Date(f.clock.now() + hours * 3600_000).toISOString())
  const marked = (minutes: number) => [f.clock.advance(minutes * 60_000, { replay: true }), spokenTurns(f.ctx)].at(-1)
  resets(3)
  f.voice.turns.mark('general')
  expect(marked(5)).toEqual(['general']) // no wake yet
  await lookAtLimits(svc)
  expect(marked(5)).toEqual([])
  resets(4)
  for (let tries = 0; tries < 2; tries++) await lookAtLimits(svc) // the first cannot set the new one
  const [wake, ...more] = svc.wakeMe.store.allOpen()
  f.voice.turns.handed(wakeMessageId(wake?.id ?? ''), 'general')
  expect([more, marked(0), early]).toEqual([[], ['general'], [true, true, true]])
})

test('a cut turn that will go on is not rest, for a day', async () => {
  const f = fakeCall()
  const home = f.useHome()
  const at = f.clock.now()
  writeFileSync(join(home, 'run', 'main-sdk-turn'), JSON.stringify({ at }))
  writeTrip(home, { state: 'parked', cut_turn: { at: new Date(at).toISOString(), goes_on: true } }, at)
  for (const chat of ['general', 'trip']) f.voice.turns.mark(chat)
  for (const chat of ['general', 'trip']) f.voice.turns.typed(chat)
  f.clock.advance(20 * 60_000)
  expect(spokenTurns(f.ctx).sort()).toEqual(['general', 'trip'])
  f.clock.advance(24 * 3600_000, { replay: true }) // each look is one timer
  expect(spokenTurns(f.ctx)).toEqual([])
})

test('after an update or a broken-off conversation the 15 minutes hold, and lately spoken work is marked', async () => {
  const f = fakeCall()
  const at = (minutes: number) => f.clock.now() - minutes * 60_000
  f.ctx.store.kvSet('handsfree.word', String(at(14))) // as an older build wrote it
  expect([f.allowed(), f.allowed(61_000)]).toEqual([false, true])
  f.ctx.store.kvSet('spoken:general', `m_1 ${at(14)}`)
  f.ctx.store.kvSet('spoken:trip', `m_2 ${at(16)}`)
  new Handsfree(f.ctx).turns.stop()
  expect(spokenTurns(f.ctx)).toEqual(['general'])
  const g = fakeCall()
  const held = () => [g.allowed(14 * 60_000), g.allowed(61_000)]
  noteConversation(g.ctx, true) // left open by a bridge that stopped: the next conversation keeps its time
  await g.start()
  await g.ask({ action: 'stop' })
  expect(held()).toEqual([false, true])
  await g.start()
  g.advance(5 * 60_000 - 1000)
  g.words('Thanks.')
  await g.ask({ action: 'stop' })
  expect(held()).toEqual([false, true])
  await g.start()
  g.voice.stop('shutdown')
  expect(held()).toEqual([false, true])
})

test('a spoken message handed over by the router or read_inbound marks its work', async () => {
  const { h, ctx } = await voiceHarness()
  const router = new ThreadRouter(ctx, async () => {})
  const note = (message_id: string, kind = 'owner') => ({
    content: 'x',
    meta: { message_id, thread_id: 'general', kind, trust: 'owner' },
  })
  const marked = () => spokenTurns(ctx).map((chat) => [chat, markSpokenTurn(ctx, chat, false)][0])
  const row = { thread_id: 'trip', woke_at: 0, deadline_at: 0, cold: false }
  await router.route(note('m_new'))
  expect(marked()).toEqual(['general'])
  workerStoreOf(ctx).addRoute({ ...row, message_id: 'm_late', notification: note('m_late', 'system') })
  await router.route(note('m_late', 'system'))
  expect(marked()).toEqual(['general'])
  workerStoreOf(ctx).addRoute({ ...row, message_id: 'm_wake', notification: note('m_wake') })
  router.wake('trip', 'message')
  expect(marked()).toEqual(['trip'])
  queueMainInbound(ctx.store.db, h.home, note('m_read'), Date.now())
  await readInboundTool.handler(ctx, {})
  expect(marked()).toEqual(['general'])
  router.close()
  await h.stop()
})

test('the recent chat a call is given holds no shared note', async () => {
  const h = fakeCall()
  const row = { kind: 'text', author: 'owner' } as MessageT
  const { messages } = h.ctx.store.page({ thread_id: 'general', limit: 8 })
  messages.push({ ...row, text: 'typed here' }, { ...row, text: 'a note', via: 'share' })
  await h.start()
  await h.ask({ action: 'chat', thread_id: 'elsewhere' }) // gives the call its context again
  expect(['typed here', 'a note'].map((t) => h.sent.some((s) => s.includes(t)))).toEqual([true, false])
})
