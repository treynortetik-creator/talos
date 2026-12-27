// The owner's lists as this tab last heard them from the Mac (protocol widgets.ts), so a card that scrolls back into view does not show the
// old ticks first. In memory only; emptied at every session end (auth/session.ts). null: the agent deleted it.
import type { FrameOf, WidgetT } from '@talos-app/protocol'
import { create } from 'zustand'

export const useWidgets = create<{ byId: Record<string, WidgetT | null> }>(() => ({ byId: {} }))

/** Keeps `widget` unless a newer version is here already. */
export function putWidget(id: string, widget: WidgetT | null): void {
  useWidgets.setState(({ byId }) => {
    const have = byId[id]
    if (widget && have && have.updated_at > widget.updated_at) return { byId }
    return { byId: { ...byId, [id]: widget } }
  })
}

/** The Mac's news: a list this tab knows and that is no longer among `ids` was deleted. */
export function onWidgetState(f: Pick<FrameOf<'widget.state'>, 'ids' | 'widget'>): void {
  const known = Object.keys(useWidgets.getState().byId)
  for (const id of known) if (!f.ids.includes(id)) putWidget(id, null)
  if (f.widget) putWidget(f.widget.id, f.widget)
}

export const resetWidgets = (): void => useWidgets.setState({ byId: {} })
