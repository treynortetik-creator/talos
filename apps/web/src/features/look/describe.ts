// What the panels will show, gathered at the start of a switch while the screen being left is still on the page: its real
// layout, the recent messages of both threads for the fallback, and the name of the thread on every other panel. All of it is
// held in the plan for this one switch and dropped with it; nothing is stored.
import type { ClientState } from '../../lib/client.ts'
import type { Plan } from './controller.ts'
import { readLayout } from './layoutRead.ts'
import { recentRows } from './panelDraw.ts'
import { slotFor } from './slots.ts'

export function describePanels(
  plan: Plan,
  root: HTMLElement,
  vp: { w: number; h: number },
  st: Pick<ClientState, 'threads' | 'messages' | 'readUpto'>,
  agent: string,
) {
  const start = performance.now()
  plan.from.draw = readLayout(root, vp)
  try {
    performance.measure('look:layout-read-outgoing', { start, end: performance.now() })
  } catch {}
  const rowsOf = (key: string) =>
    st.threads.some((t) => t.id === key) ? recentRows(st.messages[key], st.readUpto?.[key], agent) : []
  plan.from.rows = rowsOf(plan.from.key)
  plan.to.rows = rowsOf(plan.to.key)
  plan.to.read = () => readLayout(root, vp)
  const names: Record<number, string> = {}
  for (const t of [...st.threads].filter((x) => !x.archived).sort((a, b) => a.order - b.order))
    names[slotFor(t.id).index] ??= t.name
  plan.names = names
}
