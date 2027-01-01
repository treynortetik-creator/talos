import { expect, test } from 'bun:test'
import type { MessageT } from '@talos-app/protocol'
import { alwaysAllowedNow, noteSpoken, spokenBlocksAsk } from '../src/always-allow.ts'
import { noteOwnerDevice } from '../src/inbound-messages.ts'
import { fakeCall } from './handsfree-fake.ts'

test('hands-free keeps the key on the Mac, requires a tap and stops for silence or cost', async () => {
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
  expect((await f.ask({ action: 'next' })).news?.map((n) => n.type)).not.toContain('chat')
  expect(await f.reconnect()).toBe(1)
  f.advance(300000)
  expect((await f.ask({ action: 'next' })).problem).toBe('silence')
  await f.start()
  f.event({ type: 'response.done', response: { usage: { output_tokens: 1000000 } } })
  expect(f.sent.at(-1)).toContain('monthly')
  f.advance(10000)
  expect([(await f.ask({ action: 'next' })).problem, f.hungUp.length]).toEqual(['cap', 3])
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

test('a new question keeps the offered answer for later', async () => {
  const f = fakeCall()
  await f.start()
  f.spoken()
  await f.ask({ action: 'chat', thread_id: 'elsewhere' })
  f.reply()
  f.event({ type: 'input_audio_buffer.speech_started' })
  f.spoken()
  f.event({ type: 'input_audio_buffer.speech_stopped' })
  f.advance(1500)
  await f.ask({ action: 'offer', yes: true })
  f.event({ type: 'output_audio_buffer.stopped' })
  expect(f.sent.at(-1)).toContain('Two lemons.')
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

test('a month saved far ahead comes back without freeing anything, and one charge adds one session at most', async () => {
  const f = fakeCall()
  await f.start()
  const usd = async (day: string) => {
    f.clock.set(Date.parse(`${day}T12:00:00Z`))
    return (await f.ask({ action: 'status' })).usd
  }
  await usd('2027-10-02') // the clock was far ahead once
  f.event({ type: 'response.done', response: { usage: { output_tokens: 100000 } } })
  expect((await f.ask({ action: 'status' })).minutes).toBe(60)
  expect([await usd('2026-10-28'), await usd('2026-07-01'), await usd('2026-10-28')]).toEqual([2.4, 2.4, 2.4])
  expect(await usd('2026-11-02')).toBe(0)
})

test('spoken words and approvals: always-allowed actions wait while talking and 15 minutes after, asks two hours', async () => {
  const f = fakeCall()
  const allowed = () => alwaysAllowedNow(f.ctx, 'email')
  const after = (minutes: number) => {
    f.clock.set(f.clock.now() + minutes * 60_000)
    return allowed()
  }
  /** A conversation left open while only the voice is heard. */
  const listen = (times: number) => {
    for (let i = 0; i < times; i++) {
      f.advance(240_000)
      f.event({ type: 'output_audio_buffer.started' })
      f.event({ type: 'output_audio_buffer.stopped' })
    }
  }
  const heard = async () => {
    await f.start()
    f.event({ type: 'input_audio_buffer.speech_stopped' })
    await f.ask({ action: 'stop' })
  }
  await f.start()
  f.spoken()
  listen(5)
  expect(allowed()).toBe(false) // open, 20 minutes after the last word
  await f.ask({ action: 'stop' })
  expect(allowed()).toBe(true)
  await heard()
  expect([after(14), after(2), spokenBlocksAsk(f.ctx)]).toEqual([false, true, true])
  await heard()
  expect([after(-24 * 60), after(14), after(2)]).toEqual([false, false, true]) // a clock set back
  await f.start()
  listen(3)
  f.voice.stop('shutdown') // as when the bridge restarts
  expect([after(14), after(2)]).toEqual([false, true])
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
