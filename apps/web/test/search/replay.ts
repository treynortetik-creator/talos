// A SearchClient built from the captures: the REAL socket search code (createSocketSearch) with the relay and Mac replaced
// by the captured frames the real bridge sent. A page request finds the captured step with the same thread and anchors.
import { type FrameOf, newUlid } from '@talos-app/protocol'
import type { TalosClientError } from '../../src/lib/client.ts'
import { createSocketSearch } from '../../src/lib/socketSearch.ts'
import type { SearchClient } from '../../src/lib/v2Client.ts'
import { SCENARIOS, type Step } from './captured.ts'

export function replayClient(socketError?: TalosClientError): SearchClient {
  const steps = Object.values(SCENARIOS).flatMap((s) => s.steps)
  const stepFor = (req: Record<string, unknown>): Step | undefined =>
    steps.find((s) => {
      const r = s.request
      return (
        s.sent_by_bridge[0]?.type === 'history.page' &&
        r.thread_id === req.thread_id &&
        r.around_id === req.around_id &&
        r.before_id === req.before_id &&
        r.after_id === req.after_id
      )
    })
  return createSocketSearch({
    async sendAndWait() {
      if (socketError) throw socketError
      return new Promise(() => {}) // the Mac never answers (the UI's own timeout applies)
    },
    on: () => () => {},
    async requestPage(frame) {
      const s = stepFor(frame)
      await Promise.resolve()
      const out = s?.sent_by_bridge[0] as FrameOf<'history.page'> | undefined
      if (!out)
        return {
          type: 'history.page',
          request_id: newUlid(),
          thread_id: String(frame.thread_id),
          messages: [],
          has_more: false,
        } as never
      return { ...out, request_id: String(frame.request_id) }
    },
    features: () => ['search/1'],
    macOnline: () => true,
  })
}
