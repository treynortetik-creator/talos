// Threads and cards the owner snoozed on Home. They are kept in config.json (`snoozed`), the store every device already syncs, so
// a snooze made on one device holds on all of them. Each row is its own key, so two devices that snooze different rows never undo
// each other. Read leniently (an entry that is not valid is no snooze), written strictly. The Mac drops what has run out when it
// saves a snooze (`withoutPastSnoozes`). An Inbox item's snooze is not here: the relay keeps it.
import { z } from 'zod'
import { IsoTs } from './ids.ts'

const RowId = z.string().min(1).max(200)
const Wait = z.string().max(100)

/** `wait`: when what a thread waited for began (empty: it waited for nothing). The snooze holds back that wait, not the next one. */
const Snooze = z.object({ until: IsoTs, wait: Wait.optional() })
const SnoozeWrite = z.strictObject({ until: IsoTs, wait: Wait.nullable().optional() }).nullable()
export type SnoozeT = z.infer<typeof Snooze>

/** Keyed by the row's id on Home: a card, a thread, or Main's own wait. */
export const SnoozedRows = z.record(z.string(), z.unknown()).transform((raw): Record<string, SnoozeT> => {
  const out: [string, SnoozeT][] = []
  for (const [id, v] of Object.entries(raw)) {
    const s = Snooze.safeParse(v)
    if (s.success && RowId.safeParse(id).success) out.push([id, s.data])
  }
  return Object.fromEntries(out)
})

/** Whether a patch of `snoozed` is fit to be saved: a snooze, or null to end one, for each row it names. */
export const snoozedWritable = (v: unknown): boolean => v === null || z.record(RowId, SnoozeWrite).safeParse(v).success

/** The snoozes that still hold at `nowMs`. */
export const withoutPastSnoozes = (rows: Record<string, SnoozeT>, nowMs: number): Record<string, SnoozeT> =>
  Object.fromEntries(Object.entries(rows).filter(([, s]) => Date.parse(s.until) > nowMs))
