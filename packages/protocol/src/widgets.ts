// Ported from t3code packages/contracts/src/homeWidget.ts, apps/server/src/homeWidgets.ts (applyPhoneEdits, nextUpdatedAt), commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// A list or note the agent made because the owner asked: shown in the chat. iPhone apps before 0.1.104 also show it on the Home Screen.
// The agent writes it, the Mac keeps it, the owner ticks it. Only text and a list to tick: it never runs code, holds no link and no
// button, and a tick is a mark on the owner's own list. It never starts work and never answers a question.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { IsoTs, ThreadId, Ulid, WidgetId, WidgetKeyId } from './ids.ts'

/** In `ready.features`: this relay takes `widget.state` and `widget.request`. */
export const WIDGETS_FEATURE = 'widgets/1'

export const WIDGET_LIMITS = {
  /** Enough for any real Home Screen; stops a looping agent from filling the store. */
  widgets: 50,
  /** One thread's share of them, so a thread that keeps making lists does not leave the others none. */
  perThread: 10,
  titleChars: 60,
  textChars: 200,
  elements: 6,
  items: 30,
  /** One widget as JSON, in UTF-8 bytes: all of them together must stay small enough for a widget on a phone. */
  bytes: 8 * 1024,
  /** The next schedules the Mac tells: enough for a day the Mac is away. */
  runs: 8,
  runNameChars: 60,
} as const

const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim() === s && !/[\p{Cc}\u2028\u2029]/u.test(s), { message: 'one line, no spaces around it' })

export const WidgetTitle = line(WIDGET_LIMITS.titleChars)
const WidgetText = line(WIDGET_LIMITS.textChars)

/** `at`: when `done` was last set, by the Mac's clock. */
export const WidgetItem = z.strictObject({ text: WidgetText, done: z.boolean(), at: IsoTs.optional() })
export const WidgetElement = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: WidgetText }),
  z.strictObject({ type: z.literal('list'), items: z.array(WidgetItem).min(1).max(WIDGET_LIMITS.items) }),
])
const WidgetElements = z.array(WidgetElement).min(1).max(WIDGET_LIMITS.elements)

export const Widget = z
  .strictObject({
    id: WidgetId,
    title: WidgetTitle,
    elements: WidgetElements,
    /** The thread it was made in; its card shows only there. */
    thread_id: ThreadId,
    created_at: IsoTs,
    /** Its version: every change moves it forward. */
    updated_at: IsoTs,
    /** Set by older versions, for the widget Today, which iPhone apps before 0.1.104 have. Kept so that their lists still read. */
    today_at: IsoTs.optional(),
  })
  .refine((w) => new TextEncoder().encode(JSON.stringify(w)).length <= WIDGET_LIMITS.bytes, { message: 'too long' })
export type WidgetT = z.infer<typeof Widget>
export type WidgetItemT = z.infer<typeof WidgetItem>
export type WidgetElementT = z.infer<typeof WidgetElement>

/** What a message carries about a widget (`Message.widget`): which one, and how it was then, for a Mac that cannot be asked. */
export const WidgetRef = z.strictObject({ widget_id: WidgetId, title: WidgetTitle, elements: WidgetElements })
export type WidgetRefT = z.infer<typeof WidgetRef>

/** One tap, as an absolute value. It names the place AND the words it was made on, so it never lands on an item that moved or changed. */
export const WidgetTick = z.strictObject({
  element: z.number().int().min(0).max(WIDGET_LIMITS.elements),
  item: z.number().int().min(0).max(WIDGET_LIMITS.items),
  text: WidgetText,
  done: z.boolean(),
  /** When it was tapped, for a tap that may have waited; a tap made and answered now has none. */
  at: IsoTs.optional(),
})
export type WidgetTickT = z.infer<typeof WidgetTick>
export const WidgetTicks = z.array(WidgetTick).min(1).max(WIDGET_LIMITS.items)

/**
 * The elements with each tick whose item still has the same place and the same words, and whose mark is not newer than the tap;
 * `applied` counts the items that took one. With `nowMs` an item ticked by a tap of now gets that time.
 */
export function applyWidgetTicks(
  elements: readonly WidgetElementT[],
  ticks: readonly WidgetTickT[],
  nowMs?: number,
): { elements: WidgetElementT[]; applied: number } {
  let applied = 0
  const next = elements.map((e, element): WidgetElementT => {
    if (e.type !== 'list') return e
    const items = e.items.map((it, item) => {
      let next = it
      for (const t of ticks) {
        if (t.element !== element || t.item !== item || t.text !== it.text) continue
        if (t.at && next.at && Date.parse(t.at) <= Date.parse(next.at)) continue
        const at = t.at ?? (nowMs === undefined ? next.at : nextWidgetVersion(next.at, nowMs))
        next = { ...next, done: t.done, ...(at ? { at } : {}) }
      }
      if (next !== it) applied++
      return next
    })
    return { ...e, items }
  })
  return { elements: next, applied }
}

/** `updated_at` is the version, so it moves forward also when the clock did not; an item's `at` likewise. */
export function nextWidgetVersion(previous: string | undefined, nowMs: number): string {
  const was = previous === undefined ? Number.NEGATIVE_INFINITY : Date.parse(previous)
  return new Date(Math.max(nowMs, was + 1)).toISOString()
}

/** The owner's app asks the Mac for one widget, or ticks items in it. Signed, answered to the asking socket only, never stored. */
export const WidgetRequestFrame = ownerFrame('widget.request', {
  request_id: Ulid,
  widget_id: WidgetId,
  ticks: WidgetTicks.optional(),
})

/** `widget`: as it is now, after the ticks; null when the agent deleted it. */
export const WidgetResultFrame = frame('widget.result', { request_id: Ulid, widget: Widget.nullable() })

/** One of the next schedules, for the widget Today of iPhone apps before 0.1.104: when, and its name. Never what it does. */
export const WidgetRun = z.strictObject({ at: IsoTs, name: line(WIDGET_LIMITS.runNameChars) })
export type WidgetRunT = z.infer<typeof WidgetRun>
const WidgetRuns = z.array(WidgetRun).max(WIDGET_LIMITS.runs)

/** The Mac's news: `runs`, when they changed, are the next schedules; `ids` is every widget there is (one that is missing was deleted), `widget` is the one that changed. */
export const WidgetStateFrame = frame('widget.state', {
  ids: z.array(WidgetId).max(WIDGET_LIMITS.widgets),
  widget: Widget.optional(),
  runs: WidgetRuns.optional(),
})

/**
 * How the agent is, for the widget Talos (`runs`: only for Today, see WidgetRun), made by the relay when a phone asks. `text`: the open question's title, or what the agent
 * says it is doing. `ref`: the thread, as a notification names it. `offline_since`: null while the Mac is connected.
 */
export const WidgetGlance = z.object({
  state: z.enum(['needs', 'working', 'quiet']),
  text: z.string().max(120).optional(),
  ref: z.string().optional(),
  offline_since: IsoTs.nullable(),
  runs: WidgetRuns,
})
export type WidgetGlanceT = z.infer<typeof WidgetGlance>

/**
 * Ticks made on the Home Screen of a phone whose app is older than 0.1.104, from the relay to the Mac. Not a queued frame: the relay keeps the newest tick of each item and
 * sends it again until a `widget.state` shows it. The relay speaks here for the phone's narrow key, not for a signed owner frame, so the
 * Mac does with it only what this frame can say: mark an item that has these very words.
 */
export const WidgetTicksFrame = frame('widget.ticks', { widget_id: WidgetId, ticks: WidgetTicks })

// ---- the phone's key (relay core/widgets.ts) -------------------------------------------------------------------------------
/** `Authorization: Bearer talos_widget_<43 base64url>` (32 random bytes). Hashed at rest; told once. */
export const WIDGET_SECRET_RE = /^talos_widget_[A-Za-z0-9_-]{43}$/
/** `have`: the key this phone holds; it is kept when it is still this phone's, else a new one is made. */
export const WidgetKeyBody = z.strictObject({ have: WidgetKeyId.optional() })
export const WidgetKeyAnswer = z.object({ id: WidgetKeyId, secret: z.string().regex(WIDGET_SECRET_RE).optional() })
/** `now`: the phone's clock at this post, so a phone whose clock is off still says truly how long ago each tap was. */
export const WidgetTicksBody = z.strictObject({ widget_id: WidgetId, now: IsoTs, ticks: WidgetTicks })

export const WIDGET_WORDING = {
  notReady: "Your Mac can't open this list right now. Try again in a moment.",
} as const
