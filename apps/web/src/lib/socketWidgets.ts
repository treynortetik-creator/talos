// The socket WidgetsClient: one signed `widget.request`, the answer routed back by `request_id` (askRead in socket-requests.ts). The relay
// carries the answer, so it must fit the schema and be the list that was asked for.
import { newUlid, WIDGET_WORDING, WidgetResultFrame } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { WidgetsClient } from './v2Client.ts'

export function createSocketWidgets(d: {
  /** Signs and sends `frame`, resolves with the `widget.result` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
}): WidgetsClient {
  const ask: WidgetsClient['tick'] = async (id, ticks) => {
    const f = await d.ask({
      type: 'widget.request',
      request_id: newUlid(),
      widget_id: id,
      ...(ticks.length ? { ticks } : {}),
    })
    const p = WidgetResultFrame.safeParse(f)
    if (!p.success || (p.data.widget && p.data.widget.id !== id))
      throw new TalosClientError('bad_frame', WIDGET_WORDING.notReady)
    return p.data.widget
  }
  return { read: (id) => ask(id, []), tick: ask }
}
