// When each thread was last used and which ones sleep (migration 0033; a trigger there notes every message and card, and wakes the
// thread). Every device gets the same facts, so all of them fold away the same threads.
import type { FrameOf, ThreadUseT } from '@talos-app/protocol'
import type Database from 'better-sqlite3'

const iso = (ms: number) => new Date(ms).toISOString()

export function threadUse(db: Database.Database): ThreadUseT {
  const rows = db.prepare('select thread_id t, used_at at, asleep_seq seq from core_thread_use').all() as Array<{
    t: string
    at: number
    seq: number | null
  }>
  const threads = rows.filter((r) => r.t !== '')
  return {
    since: iso(rows.find((r) => r.t === '')?.at ?? 0),
    used: Object.fromEntries(threads.filter((r) => r.at > 0).map((r) => [r.t, iso(r.at)])),
    asleep: Object.fromEntries(threads.flatMap((r) => (r.seq === null ? [] : [[r.t, r.seq] as const]))),
  }
}

/** What every device is told. */
export function setSleep(
  db: Database.Database,
  frame: Pick<FrameOf<'thread.sleep'>, 'thread_ids' | 'asleep'>,
  seq: number,
  now: number,
): Pick<FrameOf<'thread.sleep'>, 'thread_ids' | 'asleep' | 'seq' | 'at'> {
  const { thread_ids, asleep } = frame
  const put = db.prepare(
    asleep
      ? 'insert into core_thread_use (thread_id, used_at, asleep_seq) values (@t, 0, @v) on conflict (thread_id) do update set asleep_seq = @v'
      : 'insert into core_thread_use (thread_id, used_at) values (@t, @v) on conflict (thread_id) do update set used_at = @v, asleep_seq = null',
  )
  db.transaction(() => {
    for (const t of thread_ids) put.run({ t, v: asleep ? seq : now })
  })()
  return { thread_ids, asleep, ...(asleep ? { seq } : { at: iso(now) }) }
}
