// The live bridge's side of the owner's lists (store.ts): answers the app (read one, tick it) and tells the relay what changed. A tick
// is written to the list and nothing else: no message, no wake-up, no answer to a card. The agent sees it when it next calls widget_list.
import {
  clipUnits,
  type FrameOf,
  isWakeJobId,
  type ScheduleSnapshotT,
  safeLine,
  WIDGET_LIMITS,
  WIDGETS_FEATURE,
  type WidgetRunT,
  type WidgetStateFrame,
  type WidgetT,
} from '@talos-app/protocol'
import type { z } from 'zod'
import type { Clock } from '../clock.ts'
import type { WidgetStore } from './store.ts'

type News = Pick<z.infer<typeof WidgetStateFrame>, 'ids' | 'widget' | 'runs'>

/** A schedule with more times a day than this is a look around, not a plan: it would fill Today on its own. */
const PLAN_TIMES_MAX = 4

/** The next schedules, soonest first: when, and the name. Read from the last look at the scheduler; not the agent's own timers. */
export function nextRuns(snap: ScheduleSnapshotT, now: number): WidgetRunT[] {
  if (snap.health.paused_all) return []
  return snap.schedules
    .filter((s) => s.enabled && !s.paused && !isWakeJobId(s.id))
    .filter((s) => s.when.type !== 'times' || s.when.times.length <= PLAN_TIMES_MAX)
    .flatMap((s) => {
      // one name the relay can't take would cost the whole message
      const line = safeLine(s.name).replace(/\s+/g, ' ').trim()
      const name = clipUnits(line, WIDGET_LIMITS.runNameChars).trim()
      return s.next_run && Date.parse(s.next_run) > now && name ? [{ at: s.next_run, name }] : []
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(0, WIDGET_LIMITS.runs)
}

export class WidgetService {
  private on = false
  /** The version of each widget the relay was last told; null: nothing yet on this connection. */
  private told: Map<string, string> | null = null
  private toldRuns = ''

  /** `send` returns false when the frame did not leave. */
  constructor(
    private readonly store: WidgetStore,
    private readonly clock: Pick<Clock, 'now'>,
    private readonly send: (news: News) => boolean,
    /** The scheduler as last read; null before the first look. */
    private readonly schedules: () => ScheduleSnapshotT | null = () => null,
  ) {}

  onReady(features: readonly string[]): void {
    this.on = features.includes(WIDGETS_FEATURE)
    this.told = null
    this.toldRuns = ''
  }

  handle(f: FrameOf<'widget.request'>): { widget: WidgetT | null } {
    const widget = f.ticks ? this.store.tick(this.clock.now(), f.widget_id, f.ticks) : this.store.get(f.widget_id)
    if (f.ticks) this.tick()
    return { widget: widget ?? null }
  }

  /** Ticks from a phone's Home Screen (`widget.ticks`). A list that is gone, or an item that changed since, takes nothing. The news of the change tells the relay it landed. */
  landed(f: Pick<FrameOf<'widget.ticks'>, 'widget_id' | 'ticks'>): void {
    this.store.tick(this.clock.now(), f.widget_id, f.ticks)
  }

  /** From the bridge's poll: whatever any session or the owner changed since the last look. */
  tick(): void {
    if (!this.on) return
    const all = this.store.list()
    const ids = all.map((w) => w.id)
    const told = this.told
    const changed = all.filter((w) => told?.get(w.id) !== w.updated_at)
    const gone = told ? [...told.keys()].some((id) => !ids.includes(id)) : true
    const snap = this.schedules()
    const runs = snap && nextRuns(snap, this.clock.now())
    const runsKey = runs ? JSON.stringify(runs) : this.toldRuns
    if (!changed.length && !gone && runsKey === this.toldRuns) return
    const next = new Map([...(told ?? [])].filter(([id]) => ids.includes(id)))
    if (runs && runsKey !== this.toldRuns) {
      if (!this.send({ ids, runs })) return
      this.toldRuns = runsKey
    } else if (!changed.length && !this.send({ ids })) return
    // oldest first, so the one changed last is also the last to arrive
    for (const widget of changed.reverse()) {
      if (!this.send({ ids, widget })) return
      next.set(widget.id, widget.updated_at)
      this.told = next
    }
    this.told = next
  }
}
