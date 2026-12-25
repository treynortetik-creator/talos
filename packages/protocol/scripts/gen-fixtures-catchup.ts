// The catch-up frames of gen-fixtures.ts, and one that tells every device, in a file of their own so that one stays under the size limit.
type Env = (type: string, n: number) => Record<string, unknown>

export const catchupFixtures = <M extends { id: string }>(env: Env, TS: string, agentMessage: M) => ({
  'catchup.batch': { ...env('catchup.batch', 40), from_seq: 1, to_seq: 1, frames: [{ type: 'reply' }], more: false },
  'catchup.reset': { ...env('catchup.reset', 41), min_seq: 100 },
  'catchup.request': { ...env('catchup.request', 42), since_seq: 4000 },
  'catchup.summary': {
    ...env('catchup.summary', 43),
    since_seq: 4000,
    threads: [{ thread_id: 'general', unread: 2, last_ts: TS, needs_you: true }],
    open_cards: 1,
    overnight: { counts: { github: 3 } },
  },
  'catchup.snapshot': {
    ...env('catchup.snapshot', 43),
    to_seq: 4182,
    threads: ['general'],
    messages: [agentMessage],
    cards: [],
    pending: ['c_01JBF3V7Q8K2M4N6P8R0S2T4V6'],
    receipts: [{ message_id: agentMessage.id, state: 'seen' }],
    app_states: [{ view_id: 'av_01JBF3V7Q8K2M4N6P8R0S2T4V6', state: 'superseded' }],
  },
  'thread.sleep': { ...env('thread.sleep', 38), thread_ids: ['general'], asleep: true, seq: 4181 },
})
