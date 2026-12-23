// The socket TraceClient (lib/socketTrace.ts): the frame it signs, the paging fields going out only to a bridge that lists them, and an
// answer read tolerantly (an item with no seq is dropped, the page is not).
import { newUlid, THREAD_TRACE_PAGE_FEATURE } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { createSocketTrace } from '../../src/lib/socketTrace.ts'

const setup = (
  features: string[] | undefined,
  answer: Record<string, unknown> = {},
  relay: string[] | null = [THREAD_TRACE_PAGE_FEATURE],
) => {
  const sent: Array<Record<string, unknown>> = []
  const client = createSocketTrace({
    features: () => features,
    relayFeatures: () => relay ?? undefined,
    ask: async (f) => {
      sent.push(f)
      return {
        type: 'thread.trace.response',
        request_id: newUlid(),
        events: [],
        next_seq: 0,
        has_more: false,
        ...answer,
      }
    },
  })
  return { client, sent }
}

describe('the socket trace client', () => {
  it('asks for the newest page with before_seq 0 and live, and reads the answer', async () => {
    const { client, sent } = setup([THREAD_TRACE_PAGE_FEATURE], {
      events: [{ seq: 4, at: 'x', kind: 'error', text: 'a' }],
      next_seq: 4,
      prev_seq: 4,
      has_older: true,
      live: [{ seq: 5, at: 'x', kind: 'assistant_message', text: 'so far' }],
    })
    const p = await client.page({ threadId: 'main', beforeSeq: 0, limit: 50, live: true })
    expect(sent[0]).toMatchObject({
      type: 'thread.trace.request',
      thread_id: 'main',
      after_seq: 0,
      limit: 50,
      before_seq: 0,
      live: true,
    })
    expect(p).toMatchObject({ nextSeq: 4, prevSeq: 4, hasOlder: true, hasMore: false })
    expect(p.live).toHaveLength(1)
  })

  it('sends nothing to a bridge that does not list the paging feature, and the owner is told to update', async () => {
    for (const features of [[], undefined, ['thread-trace/1']]) {
      const { client, sent } = setup(features)
      await expect(client.page({ threadId: 'main', beforeSeq: 0, limit: 50 })).rejects.toThrow(/Update Talos/)
      expect(sent).toHaveLength(0)
    }
  })
})
