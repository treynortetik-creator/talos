// A file saved on this device is restored by chip key until it has a relay reference.
// A ready attachment survives a reload: its upload reference (the media id the bridge keeps, with the name, size and hash; never
// the file's bytes) is stored beside the thread's draft, and the chip comes back ready. Without it the caption returned and
// the file silently did not. An upload that was still running, or that failed, has no reference: its name is stored under
// `lost:<thread>` (an older build does not read that key) and comes back as a failed chip, "attach it again", so Send never leaves
// it out without a word. A Send that said so, a removal or attaching it again drops the name.
// A "Send as a text file" chip is left out: its words come back into the box (fileWords.ts), and the chip would repeat them.
// A note from Memory comes back too: its place and name (never its text) are stored under `notes:<thread>`.
// The list lives under `refs:<thread>` (a thread id never holds a colon), and the time each was stored sits beside it under `refs-at:<thread>`
// (so a build from before the time was kept still reads the list). It goes with
// the rest of the device's drafts at a session end. The relay evicts media after its BUFFER_DAYS (7 by default, reported by
// /api/status), so a stored file older than that window comes back as a failed chip ("attach it again"), never as a ready
// one that Send would post as a missing file. While the window is unknown (the status can not be read) the file is kept.

import { AttachmentRef, type AttachmentRefT, MessageRef, ownValue, ShareContent } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import type { Storage } from '../../lib/storage.ts'
import { fileKey, type LocalFile, NO_ROOM } from '../../lib/waitingFiles.ts'
import { getKnownLimits } from '../health/limits.ts'
import { fetchStatus } from '../health/useHealthStatus.ts'
import { type Chip, composerResets, firstFiles, newChipKey, noteChip, useComposerStore } from './composerStore.ts'
import { otherTabOpen, tabId, tabReady } from './fileWords.ts'
import { isTooBigNote } from './uploadError.ts'

const refsKey = (threadId: string) => `refs:${threadId}`
const atKey = (threadId: string) => `refs-at:${threadId}`
const lostKey = (threadId: string) => `lost:${threadId}`
const notesKey = (threadId: string) => `notes:${threadId}`
const DAY_MS = 86_400_000
const STATUS_WAIT_MS = 4000
export const EXPIRED_NOTE = 'No longer on the relay. Attach it again.'
export const UNFINISHED_NOTE = "Didn't finish uploading. Attach it again."
/** An older relay sends no `limits`; its window was the fixed 7. Remembered so the status is not read again per thread. */
let fallbackDays: number | undefined

const savedRef = AttachmentRef.extend({ page: ShareContent.optional().catch(undefined) })
type Entry = { page?: Chip['page']; ref: AttachmentRefT; at: number; legacy: boolean }

/** The list, each file with the time it was stored; a file with no time (stored before it was kept) gets one window from now. */
async function loadRefs(storage: Storage, threadId: string, now: number): Promise<Entry[]> {
  const v = await storage.get<unknown>('drafts', refsKey(threadId))
  if (!Array.isArray(v)) return []
  const times = await fileTimes(storage, threadId)
  return v.flatMap((x): Entry[] => {
    const p = savedRef.safeParse(x)
    if (!p.success) return []
    const at = ownValue(times, p.data.media_id)
    const { page, ...ref } = p.data
    return [{ page, ref, at: at ?? now, legacy: at === undefined }]
  })
}

/** A file with no reference to store. `note` is kept only where the restart is not the reason: a lost file, one too big. */
type Lost = { page?: Chip['page']; local?: LocalFile; key: string; name: string; tab: string; note?: string }
const isLost = (v: unknown): v is Lost =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as Lost).key === 'string' &&
  typeof (v as Lost).name === 'string' &&
  typeof (v as Lost).tab === 'string' &&
  ((v as Lost).note === undefined || typeof (v as Lost).note === 'string')

/** The names of the files whose upload did not finish. One that another open tab holds may still be uploading there. */
async function loadLost(storage: Storage, threadId: string): Promise<Lost[]> {
  await tabReady() // this tab's id is its own before an entry is judged or written with it
  const v = await storage.get<unknown>('drafts', lostKey(threadId))
  const all = Array.isArray(v) ? v.filter(isLost) : []
  const elsewhere = await Promise.all(all.map((e) => otherTabOpen(e.tab)))
  return Promise.all(
    all
      .filter((_, i) => !elsewhere[i])
      .map(async (e) => {
        const local = await storage.get<LocalFile>('drafts', fileKey(threadId, e.key)).catch(() => undefined)
        return local?.file instanceof File && AttachmentRef.safeParse(local.ref).success ? { ...e, local } : e
      }),
  )
}
const lostOf = (chips: Chip[]): Lost[] =>
  chips.flatMap((c) =>
    (c.state === 'ready' && !c.local) || c.told || c.fromText !== undefined
      ? []
      : [
          {
            key: c.key,
            name: c.name,
            page: c.page,
            tab: tabId(),
            ...(c.note && (c.lost || c.note === NO_ROOM || isTooBigNote(c.note)) ? { note: c.note } : {}),
          },
        ],
  )
/** The stored names without those of files attached again while they were being read: each takes the place of one. */
function notAgain(lost: Lost[], added: Chip[]): Lost[] {
  const rest = [...lost]
  for (const c of added) {
    const i = c.file && c.fromText === undefined ? rest.findIndex((e) => !e.local && e.name === c.name) : -1
    if (i >= 0) rest.splice(i, 1)
  }
  return rest
}

/** Notes from Memory as they are stored, here and in a draft set aside. */
export const notesOfChips = (chips: Chip[]) => chips.flatMap((c) => (c.memory ? [{ ref: c.memory, name: c.name }] : []))
export function readNotes(v: unknown): Chip[] {
  return (Array.isArray(v) ? v : []).flatMap((x: { ref?: unknown; name?: unknown } | null) => {
    const ref = MessageRef.safeParse(x?.ref)
    return ref.success && typeof x?.name === 'string' ? [noteChip(ref.data, x.name)] : []
  })
}

/** When each file stored for the thread was uploaded, by media id. */
export async function fileTimes(storage: Storage, threadId: string): Promise<Record<string, number>> {
  const t = await storage.get<unknown>('drafts', atKey(threadId)).catch(() => undefined)
  if (typeof t !== 'object' || t === null || Array.isArray(t)) return {}
  return Object.fromEntries(Object.entries(t).filter((e): e is [string, number] => typeof e[1] === 'number'))
}

/** Turns the ready chips whose file is past the window into "attach it again". `uploadedAt`: undefined leaves a chip alone. */
export function expireChips(threadId: string, days: number, uploadedAt: (c: Chip) => number | undefined): void {
  const chipsNow = ownValue(useComposerStore.getState().chips, threadId) ?? []
  const past = (c: Chip) => {
    const at = c.state === 'ready' && c.ref ? uploadedAt(c) : undefined
    return at !== undefined && Date.now() - at > days * DAY_MS
  }
  if (!chipsNow.some(past)) return
  useComposerStore.getState().setChips(
    threadId,
    chipsNow.map((c) => (past(c) ? { key: c.key, name: c.name, state: 'error', note: EXPIRED_NOTE, lost: true } : c)),
  )
}

/** The relay's media window in days: the known limit, else one status read; undefined when it can not be told. */
export async function mediaWindowDays(): Promise<number | undefined> {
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

/** What the store holds for a thread, as this page last read or wrote it. */
type Kept = { written: string; lost: string; notes: string; stamps: Map<string, number> }

/** The thread's ready files as they are stored; a file seen for the first time gets its time now. */
function listOf(chips: Chip[], kept: Kept): { refs: AttachmentRefT[]; raw: string } {
  const refs = chips.flatMap((c) =>
    c.state === 'ready' && c.ref && c.fromText === undefined ? [c.page ? { ...c.ref, page: c.page } : c.ref] : [],
  )
  const now = Date.now()
  // a file put back from a draft that was set aside brings its own time
  for (const c of chips) if (c.ref && c.at !== undefined) kept.stamps.set(c.ref.media_id, c.at)
  for (const r of refs) if (!kept.stamps.has(r.media_id)) kept.stamps.set(r.media_id, now)
  return { refs, raw: stampedRaw(refs, kept.stamps) }
}

/** Stores the thread's files, each list when it differs from what the store holds. */
function writeRefs(storage: Storage, threadId: string, chips: Chip[], kept: Kept): void {
  // Durable the moment it returns: a reload right after the upload must still find it. The clear is the same write, an empty
  // list (an async delete could land after a later save).
  const save = (key: string, value: unknown) => {
    if (storage.putSync) storage.putSync('drafts', key, value)
    else void storage.put('drafts', key, value).catch(() => {})
  }
  const { refs, raw } = listOf([...firstFiles(threadId), ...chips], kept)
  if (raw !== kept.written) {
    kept.written = raw
    save(refsKey(threadId), refs)
    save(atKey(threadId), Object.fromEntries(refs.map((r) => [r.media_id, kept.stamps.get(r.media_id)])))
  }
  const notes = notesOfChips([...firstFiles(threadId), ...chips])
  const notesRaw = JSON.stringify(notes)
  if (notesRaw !== kept.notes) {
    kept.notes = notesRaw
    save(notesKey(threadId), notes)
  }
  const lost = lostOf([...firstFiles(threadId), ...chips])
  const lostRaw = JSON.stringify(lost)
  if (lostRaw === kept.lost) return
  kept.lost = lostRaw
  save(lostKey(threadId), lost)
}

/**
 * Threads whose box was closed: their files can still change (an upload starts, ends or fails, a failed send hands its files
 * back), so the lists go on being stored until the thread's box opens again or the session ends. Called only once the stored
 * lists have been read.
 */
const away = new Map<string, () => void>()
function storeWhileAway(storage: Storage, threadId: string, kept: Kept): void {
  away.get(threadId)?.()
  const reset = composerResets()
  const unsubscribe = useComposerStore.subscribe((s, before) => {
    if (composerResets() !== reset) return off()
    const chips = ownValue(s.chips, threadId)
    if (chips && chips !== ownValue(before.chips, threadId)) writeRefs(storage, threadId, chips, kept)
  })
  const off = () => {
    unsubscribe()
    if (away.get(threadId) === off) away.delete(threadId)
  }
  away.set(threadId, off)
  // A change that came just before the box closed was never seen by its write effect.
  const chips = ownValue(useComposerStore.getState().chips, threadId)
  if (chips) writeRefs(storage, threadId, chips, kept)
}

/**
 * The read of a thread's stored lists that is running, known by the files (media ids and chip keys) that were in memory when it
 * started. It is finished
 * even if the box closes meanwhile (else nothing would store that thread's files), unless the thread was opened again, which
 * starts a newer read.
 */
const reading = new Map<string, Set<string>>()

export function useChipRefs(o: { storage: Storage; threadId: string; chips: Chip[] }): boolean {
  const { storage, threadId, chips } = o
  // The thread whose stored list has been read: nothing is written before that (the chips would still be empty).
  const readFor = useRef<string | null>(null)
  /** `stamps`: when each stored file was uploaded, by media id, kept across writes so a rewrite never renews an old file. */
  const kept = useRef<Kept>({ written: '', lost: '', notes: '', stamps: new Map() })
  /** Bumped when the read ends, so the write effect compares memory with storage: a file that became ready, or left, while the
   * box was closed or the read ran has no chip change coming to store it. */
  const [readTick, setReadTick] = useState(0)
  useEffect(() => {
    readFor.current = null
    away.get(threadId)?.()
    const mine: Kept = { written: '', lost: '', notes: '', stamps: new Map() }
    kept.current = mine
    const reset = composerResets()
    let gone = false
    const now = Date.now()
    // The files already in memory as this read starts: one of them that is gone by the time the read ends was sent or removed in
    // between (nothing is written before the read, so storage still lists it), and must not be put back. The same goes for the
    // files of a read this one replaces, which never got to write.
    const before = new Set([
      ...(reading.get(threadId) ?? []),
      ...[...firstFiles(threadId), ...(ownValue(useComposerStore.getState().chips, threadId) ?? [])].flatMap((c) =>
        c.ref ? [c.key, c.ref.media_id] : [c.key],
      ),
    ])
    reading.set(threadId, before)
    /** Marks the files put back that are past the window; the next write drops their references. */
    const expire = (days: number, only: Set<string>) =>
      expireChips(threadId, days, (c) =>
        c.ref && only.has(c.ref.media_id) ? mine.stamps.get(c.ref.media_id) : undefined,
      )
    void Promise.all([
      loadRefs(storage, threadId, now).catch(() => null),
      loadLost(storage, threadId).catch(() => null),
      storage.get<unknown>('drafts', notesKey(threadId)).then(readNotes, () => null),
    ]).then(([read, lostRead, notesRead]) => {
      if (reading.get(threadId) !== before) return
      reading.delete(threadId)
      if (composerResets() !== reset) return
      const entries = read ?? []
      const live = ownValue(useComposerStore.getState().chips, threadId) ?? []
      // Chips already in memory (a thread switch, or a file dropped before this read finished) stay; a stored file not
      // among them (matched by media id) is put back in front of them, so a file added first cannot wipe the saved attachments.
      const have = new Set(live.flatMap((c) => (c.ref ? [c.ref.media_id] : [])))
      const back = entries.filter((e) => !have.has(e.ref.media_id) && !before.has(e.ref.media_id))
      for (const e of entries) mine.stamps.set(e.ref.media_id, e.at)
      // A chip keeps its key across a retry and a restart: one in memory, or gone from it since the read began, is not put back.
      const keys = new Set(live.map((c) => c.key))
      const lost = notAgain(
        (lostRead ?? []).filter((e) => !keys.has(e.key) && !before.has(e.key)),
        live.filter((c) => !before.has(c.key)),
      ).map(
        (e): Chip =>
          e.local
            ? {
                key: e.key,
                name: e.name,
                page: ShareContent.safeParse(e.page).data,
                file: e.local.file,
                local: e.local,
                state: 'ready',
              }
            : { key: e.key, name: e.name, state: 'error', note: e.note ?? UNFINISHED_NOTE, lost: true },
      )
      const notes = (notesRead ?? []).filter((c) => !keys.has(c.key) && !before.has(c.key))
      if (lost.length + notes.length > 0) useComposerStore.getState().setChips(threadId, [...lost, ...notes, ...live])
      // Nothing is put back (an empty stored list, or every stored file already in memory): the chips in memory are left as they are.
      if (back.length > 0) {
        // Shown at once, as ready: the window may take a network read to learn, and a file attached meanwhile must not
        // be able to push the stored list out.
        useComposerStore.getState().setChips(threadId, [
          ...back.map((e) => ({
            key: newChipKey(e.ref.name),
            name: e.ref.name,
            state: 'ready' as const,
            ref: e.ref,
            page: e.page,
            progress: 1,
          })),
          ...lost,
          ...notes,
          ...live,
        ])
        // Only the files put back are checked against the window; a chip already in memory keeps its state.
        const backIds = new Set(back.map((e) => e.ref.media_id))
        const known = getKnownLimits().bufferDays ?? fallbackDays
        if (known !== undefined) expire(known, backIds)
        else
          void mediaWindowDays().then((days) => {
            if (composerResets() === reset && days !== undefined) expire(days, backIds)
          })
      }
      // A list stored before the time was kept is rewritten with its stamps by the next write. When the store could not be
      // read, what it lists is not known: nothing is written over it until the files change.
      if (read === null) {
        mine.written = listOf(ownValue(useComposerStore.getState().chips, threadId) ?? [], mine).raw
      } else if (!entries.some((e) => e.legacy)) {
        mine.written = stampedRaw(
          entries.map((e) => (e.page ? { ...e.ref, page: e.page } : e.ref)),
          mine.stamps,
        )
      }
      mine.lost = JSON.stringify(lostRead?.map(({ local: _, ...e }) => e) ?? lostOf(live))
      mine.notes = JSON.stringify(notesOfChips(notesRead ?? live))
      if (gone) return storeWhileAway(storage, threadId, mine)
      readFor.current = threadId
      setReadTick((n) => n + 1)
    })
    return () => {
      gone = true
      if (readFor.current === threadId && composerResets() === reset) storeWhileAway(storage, threadId, mine)
    }
  }, [storage, threadId])
  // biome-ignore lint/correctness/useExhaustiveDependencies: readTick only re-runs the write once the read ends
  useEffect(() => {
    if (readFor.current !== threadId) return
    writeRefs(storage, threadId, chips, kept.current)
  }, [storage, threadId, chips, readTick])
  return readFor.current === threadId
}

const stampedRaw = (refs: AttachmentRefT[], stamps: Map<string, number>) =>
  JSON.stringify(refs.map((r) => [r, stamps.get(r.media_id)]))
