// A ready attachment survives a reload: its upload reference (the media id the bridge keeps, with the name, size and hash; never
// the file's bytes) is stored beside the thread's draft, and the chip comes back ready. Without it the caption returned and
// the file silently did not. An upload that was still running, or that failed, has no reference and is not stored.
// A "Send as a text file" chip is left out: its words come back into the box (fileWords.ts), and the chip would repeat them.
// The list lives under `refs:<thread>` (a thread id never holds a colon), and the time each was stored sits beside it under `refs-at:<thread>`
// (so a build from before the time was kept still reads the list). It goes with
// the rest of the device's drafts at a session end. The relay evicts media after its BUFFER_DAYS (7 by default, reported by
// /api/status), so a stored file older than that window comes back as a failed chip ("attach it again"), never as a ready
// one that Send would post as a missing file. While the window is unknown (the status can not be read) the file is kept.

import { AttachmentRef, type AttachmentRefT, ownValue } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import type { Storage } from '../../lib/storage.ts'
import { getKnownLimits } from '../health/limits.ts'
import { fetchStatus } from '../health/useHealthStatus.ts'
import { type Chip, composerResets, newChipKey, useComposerStore } from './composerStore.ts'

const refsKey = (threadId: string) => `refs:${threadId}`
const atKey = (threadId: string) => `refs-at:${threadId}`
const DAY_MS = 86_400_000
const STATUS_WAIT_MS = 4000
export const EXPIRED_NOTE = 'No longer on the relay. Attach it again.'
/** An older relay sends no `limits`; its window was the fixed 7. Remembered so the status is not read again per thread. */
let fallbackDays: number | undefined

type Entry = { ref: AttachmentRefT; at: number; legacy: boolean }

/** The list, each file with the time it was stored; a file with no time (stored before it was kept) gets one window from now. */
async function loadRefs(storage: Storage, threadId: string, now: number): Promise<Entry[]> {
  const v = await storage.get<unknown>('drafts', refsKey(threadId))
  if (!Array.isArray(v)) return []
  const t = await storage.get<unknown>('drafts', atKey(threadId)).catch(() => undefined)
  const times = typeof t === 'object' && t !== null && !Array.isArray(t) ? (t as Record<string, unknown>) : {}
  return v.flatMap((x): Entry[] => {
    const p = AttachmentRef.safeParse(x)
    if (!p.success) return []
    const at = times[p.data.media_id]
    return [{ ref: p.data, at: typeof at === 'number' ? at : now, legacy: typeof at !== 'number' }]
  })
}

/** The relay's media window in days: the known limit, else one status read; undefined when it can not be told. */
async function mediaWindowDays(): Promise<number | undefined> {
  const known = getKnownLimits().bufferDays ?? fallbackDays
  if (known !== undefined) return known
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const s = await Promise.race([
      fetchStatus(),
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error('slow')), STATUS_WAIT_MS)
      }),
    ])
    if (s.limits?.buffer_days === undefined) fallbackDays = 7
    return s.limits?.buffer_days ?? 7
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export function useChipRefs(o: { storage: Storage; threadId: string; chips: Chip[] }): void {
  const { storage, threadId, chips } = o
  // The thread whose stored list has been read: nothing is written before that (the chips would still be empty).
  const readFor = useRef<string | null>(null)
  const written = useRef('')
  /** When each stored file was uploaded, by media id: kept across writes so a rewrite never renews an old file. */
  const stamps = useRef(new Map<string, number>())
  /** Bumped when the read finds storage listing a file that left memory meanwhile, so the write effect runs and drops it. */
  const [readTick, setReadTick] = useState(0)
  useEffect(() => {
    readFor.current = null
    written.current = ''
    stamps.current = new Map()
    const reset = composerResets()
    let gone = false
    const now = Date.now()
    // The files already in memory as this read starts: one of them that is gone by the time the read ends was sent or removed in
    // between (nothing is written before the read, so storage still lists it), and must not be put back.
    const before = new Set(
      (ownValue(useComposerStore.getState().chips, threadId) ?? []).flatMap((c) => (c.ref ? [c.ref.media_id] : [])),
    )
    /** Turns the ready chips whose file is past the window into "attach it again"; the next write drops their references. */
    const expire = (days: number, only: Set<string>) => {
      const chipsNow = ownValue(useComposerStore.getState().chips, threadId) ?? []
      const past = (c: Chip) => {
        const at =
          c.state === 'ready' && c.ref && only.has(c.ref.media_id) ? stamps.current.get(c.ref.media_id) : undefined
        return at !== undefined && Date.now() - at > days * DAY_MS
      }
      if (!chipsNow.some(past)) return
      useComposerStore.getState().setChips(
        threadId,
        chipsNow.map((c) => (past(c) ? { key: c.key, name: c.name, state: 'error', note: EXPIRED_NOTE } : c)),
      )
    }
    void loadRefs(storage, threadId, now)
      .catch((): Entry[] => [])
      .then((entries) => {
        if (gone || composerResets() !== reset) return
        const live = ownValue(useComposerStore.getState().chips, threadId) ?? []
        // Chips already in memory (a thread switch, or a file dropped before this read finished) stay; a stored file not
        // among them (matched by media id) is put back in front of them, so a file added first cannot wipe the saved attachments.
        const have = new Set(live.flatMap((c) => (c.ref ? [c.ref.media_id] : [])))
        const back = entries.filter((e) => !have.has(e.ref.media_id) && !before.has(e.ref.media_id))
        // A stored file that left memory while this read ran (sent or removed): storage still lists it and no chip change is
        // coming to rewrite the list, so the write effect is run now, with the times of the files that stay kept.
        if (entries.some((e) => before.has(e.ref.media_id) && !have.has(e.ref.media_id))) {
          for (const e of entries) stamps.current.set(e.ref.media_id, e.at)
          setReadTick((n) => n + 1)
        }
        // Nothing is put back (an empty stored list, or every stored file already in memory): the chips in memory are left as they are.
        if (back.length > 0) {
          for (const e of entries) stamps.current.set(e.ref.media_id, e.at)
          // Shown at once, as ready: the window may take a network read to learn, and a file attached meanwhile must not
          // be able to push the stored list out.
          useComposerStore.getState().setChips(threadId, [
            ...back.map((e) => ({
              key: newChipKey(e.ref.name),
              name: e.ref.name,
              state: 'ready' as const,
              ref: e.ref,
              progress: 1,
            })),
            ...live,
          ])
          // A list stored before the time was kept is rewritten with its stamps by the next write.
          written.current = entries.some((e) => e.legacy)
            ? ''
            : stampedRaw(
                entries.map((e) => e.ref),
                stamps.current,
              )
          // Only the files put back are checked against the window; a chip already in memory keeps its state.
          const backIds = new Set(back.map((e) => e.ref.media_id))
          const known = getKnownLimits().bufferDays ?? fallbackDays
          if (known !== undefined) expire(known, backIds)
          else
            void mediaWindowDays().then((days) => {
              if (!gone && composerResets() === reset && days !== undefined) expire(days, backIds)
            })
        }
        readFor.current = threadId
      })
    return () => {
      gone = true
    }
  }, [storage, threadId])
  // biome-ignore lint/correctness/useExhaustiveDependencies: readTick only re-runs the write once the read ends
  useEffect(() => {
    if (readFor.current !== threadId) return
    const refs = chips.flatMap((c) => (c.state === 'ready' && c.ref && c.fromText === undefined ? [c.ref] : []))
    const now = Date.now()
    for (const r of refs) if (!stamps.current.has(r.media_id)) stamps.current.set(r.media_id, now)
    const raw = stampedRaw(refs, stamps.current)
    if (raw === written.current) return
    written.current = raw
    const at = Object.fromEntries(refs.map((r) => [r.media_id, stamps.current.get(r.media_id) ?? now]))
    // Durable the moment it returns: a reload right after the upload must still find it. The clear is the same write, an empty
    // list (an async delete could land after a later save).
    if (storage.putSync) {
      storage.putSync('drafts', refsKey(threadId), refs)
      storage.putSync('drafts', atKey(threadId), at)
    } else {
      void storage.put('drafts', refsKey(threadId), refs).catch(() => {})
      void storage.put('drafts', atKey(threadId), at).catch(() => {})
    }
  }, [storage, threadId, chips, readTick])
}

const stampedRaw = (refs: AttachmentRefT[], stamps: Map<string, number>) =>
  JSON.stringify(refs.map((r) => [r, stamps.get(r.media_id)]))
