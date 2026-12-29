import { afterEach, describe, expect, test } from 'bun:test'
import { type MessageT, newId } from '@talos-app/protocol'
import { deliverAgentMessage, snapshotUnanswered } from '../src/tools/send.ts'
import { RelayRejectedError } from '../src/transport.ts'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const message = (): MessageT =>
  ({
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'An answer.',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  }) as MessageT

describe('a reply nothing will deliver', () => {
  test('is taken out of the history again, and the error still reaches the agent', async () => {
    h = await startHarness()
    const ctx = h.bridge.ctx
    const m = message()
    ctx.seen.track('general', 'm_still_unanswered')
    ;(ctx.transport as { sendDurable: unknown }).sendDurable = async () => {
      throw new RelayRejectedError('not_owner', 'this session can only post to thread trip')
    }
    await expect(deliverAgentMessage(ctx, m, { settles: snapshotUnanswered(ctx, m.thread_id) })).rejects.toThrow(
      /not_owner/,
    )
    expect(ctx.store.getMessage(m.id)).toBeUndefined()
    expect(ctx.seen.unansweredIds('general')).toEqual(new Set(['m_still_unanswered']))
  })

  test('stays in the history when its frame was kept in the outbox, since it is still on its way', async () => {
    h = await startHarness()
    const ctx = h.bridge.ctx
    const m = message()
    ;(ctx.transport as { sendDurable: unknown }).sendDurable = async (frame: { id: string; type: string }) => {
      ctx.store.outboxAdd(frame.id, frame.type, JSON.stringify(frame), Date.now())
      throw new Error('the socket closed after the frame was kept')
    }
    await expect(deliverAgentMessage(ctx, m, { settles: snapshotUnanswered(ctx, m.thread_id) })).rejects.toThrow(
      /socket closed/,
    )
    expect(ctx.store.getMessage(m.id)?.text).toBe('An answer.')
  })
})

test('a reply only settles owner messages tracked before its acknowledgment wait', async () => {
  h = await startHarness()
  const ctx = h.bridge.ctx
  const unanswered = () => Object.keys(JSON.parse(ctx.store.kvGet('unanswered_v1') ?? '{}'))
  const ack = Promise.withResolvers<{ state: 'acked'; seq: number }>()
  ;(ctx.transport as { sendDurable: unknown }).sendDurable = () => ack.promise
  ctx.seen.track('general', 'm_before_reply')

  const reply = deliverAgentMessage(ctx, message(), { settles: snapshotUnanswered(ctx, 'general') })
  ctx.seen.track('general', 'm_during_ack')
  expect(unanswered()).toEqual(['m_before_reply', 'm_during_ack'])
  ack.resolve({ state: 'acked', seq: 41 })
  expect(await reply).toContain('sent')
  expect(unanswered()).toEqual(['m_during_ack'])
})
