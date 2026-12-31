import { afterEach, expect, mock, setDefaultTimeout, test } from 'bun:test'
import { fakeClock, t } from '@talos-app/testkit'
import { type LiveTransport, RelayRejectedError } from '../src/transport.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const say = (text: string) => (h as Harness).bridge.callTool('reply', { thread_id: 'general', text })

test('a reply nothing will deliver is taken out of the history again, and the error still reaches the agent', async () => {
  h = await startHarness()
  const ctx = h.bridge.ctx
  ctx.seen.track('general', 'm_still_unanswered')
  ;(ctx.transport as { sendDurable: unknown }).sendDurable = async (_: unknown, record: () => void) => {
    record()
    expect(ctx.store.page({ thread_id: 'general', limit: 9 }).messages.at(-1)?.text).toBe('An answer.')
    throw new RelayRejectedError('not_owner', 'this session can only post to thread trip')
  }
  const res = await say('An answer.')
  expect(res.isError).toBe(true)
  expect(res.content[0]?.text).toContain('this session can only post to thread trip')
  expect(ctx.store.page({ thread_id: 'general', limit: 9 }).messages).toEqual([])
  expect(ctx.seen.unansweredIds('general')).toEqual(new Set(['m_still_unanswered']))
})

test('a reply only settles owner messages tracked before its acknowledgment wait', async () => {
  h = await startHarness()
  const ctx = h.bridge.ctx
  const unanswered = () => Object.keys(JSON.parse(ctx.store.kvGet('unanswered_v1') ?? '{}'))
  const ack = Promise.withResolvers<{ state: 'acked'; seq: number }>()
  const send = mock(() => ack.promise)
  ;(ctx.transport as { sendDurable: unknown }).sendDurable = send
  ctx.seen.track('general', 'm_before_reply')
  const reply = say('An answer.')
  await waitFor(() => send.mock.calls.length === 1, 3000, 'the reply being sent')
  ctx.seen.track('general', 'm_during_ack')
  expect(unanswered()).toEqual(['m_before_reply', 'm_during_ack'])
  ack.resolve({ state: 'acked', seq: 41 })
  expect((await reply).content[0]?.text).toContain('sent')
  expect(unanswered()).toEqual(['m_during_ack'])
})

test('a reply on a slow line is called queued and goes out once, before the next one; a refusal after that reaches the agent', async () => {
  const clock = fakeClock()
  h = await startHarness({ clock })
  const { ctx } = h.bridge
  const transport = ctx.transport as LiveTransport
  const wire = transport as unknown as {
    client: { send(f: object): boolean }
    http: { post(f: object): Promise<never> }
  }
  const sent: Array<{ id: string }> = []
  wire.client.send = (f) => sent.push(f as { id: string }) > 0
  wire.http.post = () => Promise.reject(new Error('sent twice'))
  const queued = async (text: string) => {
    const r = say(text)
    await waitFor(() => JSON.stringify(sent.at(-1) ?? {}).includes(text), 3000, 'the reply on the line')
    clock.advance(1500)
    expect((await r).content[0]?.text).toStartWith('queued')
    return sent.at(-1)?.id as string
  }
  const kept = () => ctx.store.page({ thread_id: 'general', limit: 9 }).messages.map((m) => m.text)
  transport.onAck(await queued('Taken late.'), 41)
  transport.onError(await queued('Refused late.'), 'bad_frame', 'no')
  await waitFor(() => h?.notes.some((n) => n.content.includes('Refused late.')) === true, 3000, 'the agent told')
  expect(sent.filter((f) => JSON.stringify(f).includes('Taken late.'))).toHaveLength(1)
  expect(kept().filter((s) => s?.endsWith(' late.'))).toEqual(['Taken late.'])

  await queued('First.')
  const posted: string[] = []
  wire.http.post = (f) =>
    Promise.reject(new Error(`down ${posted.push((f as { message: { text: string } }).message.text)}`))
  Object.defineProperty(wire.client, 'connected', { value: false }) // the line drops, HTTP is tried at once
  const next = say('Second.')
  await waitFor(() => ctx.store.outboxList().some((r) => r.json.includes('Second.')), 3000, 'the second reply saved')
  clock.advance(1500)
  expect((await next).content[0]?.text).toStartWith('queued')
  clock.advance(8000)
  await waitFor(() => posted.includes('Second.'), 3000, 'the second reply offered over HTTP')
  expect(posted.filter((s) => !s.includes('Refused'))).toEqual(['First.', 'Second.']) // the owner's notice goes too
  expect(kept()).toEqual(expect.arrayContaining(['First.', 'Second.'])) // still on their way, so they stay in the history
})
