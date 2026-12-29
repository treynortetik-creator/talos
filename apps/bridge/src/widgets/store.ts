// Ported from t3code apps/server/src/homeWidgets.ts (the limit, set, applyEdits), commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// The lists and notes the agent made for the owner (protocol widgets.ts), kept in history.sqlite's key store, one row each, so a
// thread's own session and a scheduled job write the same ones the live bridge shows. A tick lands only on the item it was made on.
import {
  applyWidgetTicks,
  newId,
  nextWidgetVersion,
  WIDGET_LIMITS,
  Widget,
  type WidgetElementT,
  type WidgetItemT,
  type WidgetT,
  type WidgetTickT,
} from '@talos-app/protocol'
import type { HistoryStore } from '../history-store.ts'

type Kv = Pick<HistoryStore, 'db' | 'kvGet' | 'kvSet' | 'kvDelete' | 'kvKeys'>
const PREFIX = 'widget:'

/** What the agent writes. An item without `done` keeps the owner's tick when the list had the same words before. */
export type WidgetDraft = {
  title: string
  /** true: its first open item stands in Today; false: no longer; left out: as it was. */
  today?: boolean
  elements: Array<
    Extract<WidgetElementT, { type: 'text' }> | { type: 'list'; items: Array<{ text: string; done?: boolean }> }
  >
}

export class WidgetProblem extends Error {}

export class WidgetStore {
  constructor(private readonly kv: Kv) {}

  get(id: string): WidgetT | undefined {
    const raw = this.kv.kvGet(PREFIX + id)
    if (raw === undefined) return undefined
    try {
      const p = Widget.safeParse(JSON.parse(raw))
      return p.success ? p.data : undefined
    } catch {
      return undefined
    }
  }

  /** The one changed last comes first. */
  list(): WidgetT[] {
    return this.kv
      .kvKeys(PREFIX)
      .map((k) => this.get(k.slice(PREFIX.length)))
      .filter((w) => w !== undefined)
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
  }

  /** Makes one, or with `id` writes that one anew. Read and written in one step: a tick that arrives meanwhile is not lost. */
  save(now: number, threadId: string, draft: WidgetDraft, id?: string): WidgetT {
    return this.kv.db
      .transaction((): WidgetT => {
        const old = id === undefined ? undefined : this.get(id)
        if (id !== undefined && !old) throw new WidgetProblem(`There is no list ${id}. Call widget_list.`)
        if (!old && this.list().filter((w) => w.thread_id === threadId).length >= WIDGET_LIMITS.perThread)
          throw new WidgetProblem(
            `This thread already has ${WIDGET_LIMITS.perThread} lists, the most a thread can have. Change or delete one of them.`,
          )
        if (!old && this.kv.kvKeys(PREFIX).length >= WIDGET_LIMITS.widgets)
          throw new WidgetProblem(`There are already ${WIDGET_LIMITS.widgets} lists. Update or delete one.`)
        // equal texts are matched by their order: the second "milk" of the new list is the second "milk" of the old one
        const had = new Map<string, WidgetItemT[]>()
        for (const i of old?.elements.flatMap((e) => (e.type === 'list' ? e.items : [])) ?? [])
          had.set(i.text, [...(had.get(i.text) ?? []), i])
        const seen = new Map<string, number>()
        const item = (i: { text: string; done?: boolean }): WidgetItemT => {
          const nth = seen.get(i.text) ?? 0
          seen.set(i.text, nth + 1)
          const was = had.get(i.text)?.[nth]
          const done = i.done ?? was?.done ?? false
          // a mark that stays keeps its time, so a tick still on its way from a phone can land on it
          return { text: i.text, done, at: was?.at && was.done === done ? was.at : nextWidgetVersion(was?.at, now) }
        }
        const p = Widget.safeParse({
          id: old?.id ?? newId('wd'),
          title: draft.title,
          elements: draft.elements.map((e) => (e.type === 'list' ? { ...e, items: e.items.map(item) } : e)),
          thread_id: old?.thread_id ?? threadId,
          created_at: old?.created_at ?? new Date(now).toISOString(),
          updated_at: nextWidgetVersion(old?.updated_at, now),
          today_at: draft.today ? new Date(now).toISOString() : draft.today === false ? undefined : old?.today_at,
        })
        if (!p.success) {
          const issue = p.error.issues[0]
          throw new WidgetProblem(`${issue?.path.join('.') || 'the list'}: ${issue?.message ?? 'not valid'}`)
        }
        this.kv.kvSet(PREFIX + p.data.id, JSON.stringify(p.data))
        return p.data
      })
      .immediate()
  }

  /** The owner's ticks. The list as it is afterwards, or undefined when it is gone; unchanged when no tick fits any more. */
  tick(now: number, id: string, ticks: readonly WidgetTickT[]): WidgetT | undefined {
    return this.kv.db
      .transaction((): WidgetT | undefined => {
        const old = this.get(id)
        if (!old) return undefined
        const { elements, applied } = applyWidgetTicks(old.elements, ticks, now)
        if (applied === 0) return old
        const next = { ...old, elements, updated_at: nextWidgetVersion(old.updated_at, now) }
        this.kv.kvSet(PREFIX + id, JSON.stringify(next))
        return next
      })
      .immediate()
  }

  delete(id: string): void {
    this.kv.kvDelete(PREFIX + id)
  }

  /** A deleted thread takes its lists along. */
  forgetThread(threadId: string): void {
    for (const w of this.list()) if (w.thread_id === threadId) this.delete(w.id)
  }
}
