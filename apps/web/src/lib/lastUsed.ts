// When each thread was last used, for the quiet group (features/threads/quietThreads.ts), kept past the rows that say so: after
// a long time away the relay's reset takes this device's old rows, and without this a quiet thread would look like one this
// device never loaded.
import { type CardT, type FrameOf, type MessageT, ownValue, type ThreadUseT } from '@talos-app/protocol'
import type { ClientState } from './client.ts'

export const isoMs = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0)

export const cardUsedMs = (c: CardT): number => Math.max(isoMs(c.created_at), isoMs(c.resolution?.at))

export const rowsUsedMs = (rows: readonly MessageT[]): number =>
  rows.reduce((at, m) => Math.max(at, isoMs(m.created_at)), 0)

/** `lastUsed` after a reset: `s` is the state before it, with the rows and cards that are about to go. */
export function lastUsedAtReset(s: ClientState): Record<string, number> {
  const cards = new Map<string, number>()
  for (const c of s.cards) cards.set(c.thread_id, Math.max(cards.get(c.thread_id) ?? 0, cardUsedMs(c)))
  // fromEntries defines own keys, so a thread id such as `__proto__` cannot reach the prototype. Only threads still listed.
  return Object.fromEntries(
    s.threads.flatMap(({ id }) => {
      const known = ownValue(s.lastUsed ?? {}, id) ?? 0
      const at = Math.max(known, rowsUsedMs(ownValue(s.messages, id) ?? []), cards.get(id) ?? 0)
      return at > 0 ? [[id, at] as const] : []
    }),
  )
}

/** The relay's time of the first frame in a catch-up page; `now` when it names none, the latest it can have been. */
export function firstFrameMs(frames: readonly unknown[], now: number): number {
  const relay = (frames[0] as { relay?: { received_at?: unknown } } | null)?.relay
  const at = typeof relay?.received_at === 'string' ? Date.parse(relay.received_at) : Number.NaN
  return Number.isFinite(at) ? at : now
}

/** The relay's word after a `thread.sleep`. fromEntries again: a thread id is never a key that reaches the prototype. */
export function withSleep(use: ThreadUseT, f: Pick<FrameOf<'thread.sleep'>, 'thread_ids' | 'asleep' | 'seq' | 'at'>) {
  const others = Object.entries(use.asleep).filter(([id]) => !f.thread_ids.includes(id))
  const { at, seq } = f
  const now = <T>(v: T) => f.thread_ids.map((id) => [id, v] as const)
  return {
    ...use,
    asleep: Object.fromEntries([...others, ...(f.asleep && seq !== undefined ? now(seq) : [])]),
    used: !f.asleep && at ? Object.fromEntries([...Object.entries(use.used), ...now(at)]) : use.used,
  }
}
