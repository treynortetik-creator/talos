// The socket WaitingClient: one signed `waiting.request`, the answer routed back by `request_id` (askRead in socket-requests.ts). The relay
// carries the answer and could write anything into it, so it must fit the schema and name the thread asked, and a change must say what
// became of it: an answer that does not is never shown as done.
import { newUlid, WAITING_WORDING, WaitingResultFrame } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { WaitingAnswer, WaitingClient } from './v2Client.ts'

export type SocketWaitingDeps = {
  /** Signs and sends `frame`, resolves with the `waiting.result` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
}

export function createSocketWaiting(d: SocketWaitingDeps): WaitingClient {
  const ask = async (threadId: string, body: Record<string, unknown> & { op: string }): Promise<WaitingAnswer> => {
    const f = await d.ask({ type: 'waiting.request', request_id: newUlid(), thread_id: threadId, ...body })
    const p = WaitingResultFrame.safeParse(f)
    if (!p.success || p.data.thread_id !== threadId || (body.op !== 'list' && !p.data.outcome))
      throw new TalosClientError('bad_frame', WAITING_WORDING.failed)
    return {
      items: p.data.items.map((i) => ({ messageId: i.message_id, editable: i.editable })),
      ...(p.data.outcome ? { outcome: p.data.outcome } : {}),
    }
  }
  return {
    list: (threadId) => ask(threadId, { op: 'list' }),
    withdraw: (threadId, messageId) => ask(threadId, { op: 'withdraw', message_id: messageId }),
    replace: (threadId, messageId, text) => ask(threadId, { op: 'replace', message_id: messageId, text }),
  }
}
