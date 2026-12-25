// A clip in pieces (read aloud of a long message, made piece by piece on the Mac): which piece the one <audio> element holds,
// how long each piece is, the sums that turn the element's spot into a spot in the whole clip, and what happens when pieces
// are added, end or come back under a new URL. audioPlayer.ts owns the element and lends this what it needs (`PieceHost`), so
// the player's `cur`, `duration`, saved spots and the lock screen are over the whole clip. A piece's length comes from its
// ref, then from the element once it has loaded it. Past the last piece made so far the player waits (`awaiting`: wanted,
// shown as loading) and goes on by itself when the next one is added; a seek past what is made stops at its end and waits.
import type { AudioItem, AudioPart } from './audioTypes.ts'

/** What the player lends the pieces. */
export type PieceHost = {
  item(): AudioItem | null
  setItem(it: AudioItem): void
  setDuration(seconds: number): void
  /** Puts `src` in the element at `local` seconds (`cur`: the same spot in the whole clip), playing it when `play`. */
  load(src: string, local: number, cur: number, play: boolean, gapless?: boolean): void
  /** The element's spot in its piece (a seek still to land counts). */
  local(): number
  /** The element's source and whether it failed to load. */
  current(): { src: string; failed: boolean }
  /** After a reload of the piece playing: start it again when it had failed or is still wanted. */
  restart(wasFailed: boolean): void
  wanted(): boolean
  /** All heard, nothing more coming: forget the spot and stop. */
  finish(): void
}

export class Pieces {
  /** The piece in the element. */
  part = 0
  /** The end of the last piece was reached and the next is still being made (wanted, shown as loading). */
  awaiting = false
  /** Each piece's length in seconds, once the element has read it. */
  private durs: number[] = []
  /** Pieces already fetched, by media id: a blob URL the element can play with no network. */
  private blobs = new Map<string, string>()
  private fetching = new Map<string, AbortController>()

  constructor(private host: PieceHost) {}

  /** The pieces of the loaded clip, or null for a clip in one file. */
  get parts(): AudioPart[] | null {
    const ps = this.host.item()?.parts
    return ps && ps.length > 0 ? ps : null
  }

  /** The piece in the element is not the last of the listen: another is made, or is still being made. */
  continues(): boolean {
    const ps = this.parts
    const it = this.host.item()
    return Boolean(ps && it && (this.part + 1 < ps.length || !it.partsDone))
  }

  /** The piece in the element (read aloud asks the Mac for that file when it fails to load). */
  currentId(): string | undefined {
    return this.parts?.[this.part]?.mediaId
  }

  /**
   * Puts piece `idx` in the element at `local` seconds, playing it when `play` (one element: iOS goes on without a tap).
   * `gapless`: the listen goes on from the piece before: the player keeps the route and the playing state and calls play() at once.
   * The piece after it is fetched into a blob meanwhile, so the swap at its end has the bytes in hand.
   */
  load(idx: number, local: number, play: boolean, gapless = false): void {
    const p = this.parts?.[idx]
    if (!p) return
    const previous = this.currentId()
    this.awaiting = false
    this.part = idx
    this.host.load(this.blobs.get(p.mediaId) ?? p.src, local, this.offset(idx) + local, play, gapless)
    if (previous !== undefined && previous !== p.mediaId) this.dropBlob(previous)
    this.prefetch(idx + 1)
  }

  /** Fetches piece `idx` into a blob URL (once), so that the swap to it needs no network. Best effort: a failure plays it from its URL. */
  prefetch(idx: number): void {
    const p = this.parts?.[idx]
    if (!p || this.blobs.has(p.mediaId) || this.fetching.has(p.mediaId)) return
    if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
    const controller = new AbortController()
    this.fetching.set(p.mediaId, controller)
    fetch(p.src, { signal: controller.signal })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error('piece fetch'))))
      .then((b) => {
        if (controller.signal.aborted) return
        this.blobs.set(p.mediaId, URL.createObjectURL(b))
      })
      .catch(() => {})
      .finally(() => {
        if (this.fetching.get(p.mediaId) === controller) this.fetching.delete(p.mediaId)
      })
  }

  /** The element played its piece to the end: the next piece, or wait for it (true), or nothing left (false). */
  next(): boolean {
    const ps = this.parts
    const it = this.host.item()
    if (!ps || !it) return false
    if (this.part + 1 < ps.length) {
      this.load(this.part + 1, 0, this.host.wanted(), true) // stopped in the very moment it ended: it waits there for Play
      return true
    }
    if (it.partsDone) return false
    const previous = ps[this.part]
    if (previous) this.dropBlob(previous.mediaId)
    this.awaiting = true
    return true
  }

  /** More pieces of clip `key` (the whole list so far, in order), and whether that is all. A wait at the end goes on at once. */
  append(key: string, list: AudioPart[], done: boolean): void {
    const it = this.host.item()
    const ps = this.parts
    const merged = ps && mergeParts(ps, list)
    if (!it || it.key !== key || !merged) return
    this.host.setItem({ ...it, parts: merged, partsDone: done })
    this.host.setDuration(this.total())
    if (!this.awaiting) return void this.prefetch(this.part + 1)
    if (merged.length > this.part + 1) this.load(this.part + 1, 0, this.host.wanted(), true)
    else if (done) this.finish()
    else this.prefetch(this.part + 1)
  }

  /** Clip `key` ends for good: nothing more to wait for (all heard, or the Mac could not make the rest). */
  end(key: string): void {
    const it = this.host.item()
    if (!it || it.key !== key || !this.parts) return
    this.host.setItem({ ...it, partsDone: true })
    if (this.awaiting) this.finish()
  }

  /** A piece's file came back from the Mac under a new URL: reloaded at the same spot when it is the one playing. */
  srcChanged(key: string, mediaId: string, src: string): void {
    const it = this.host.item()
    const ps = this.parts
    const idx = ps ? ps.findIndex((p) => p.mediaId === mediaId) : -1
    if (!it || !ps || it.key !== key || idx < 0) return
    this.dropBlob(mediaId) // the file came back under a new URL: the bytes fetched from the old one are not trusted
    this.host.setItem({ ...it, parts: ps.map((p, i) => (i === idx ? { ...p, src } : p)) })
    const now = this.host.current()
    if (idx !== this.part || (now.src === src && !now.failed)) return
    this.load(idx, this.host.local(), false)
    this.host.restart(now.failed)
  }

  private finish(): void {
    this.awaiting = false
    this.host.finish()
  }

  private dropBlob(mediaId: string): void {
    const u = this.blobs.get(mediaId)
    this.blobs.delete(mediaId)
    this.fetching.get(mediaId)?.abort()
    this.fetching.delete(mediaId)
    if (u && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(u)
  }

  reset(): void {
    this.part = 0
    this.awaiting = false
    this.durs = []
    for (const id of this.fetching.keys()) this.dropBlob(id)
    for (const id of this.blobs.keys()) this.dropBlob(id)
  }

  /** The element read the length of the piece it holds. */
  setLength(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0) this.durs[this.part] = seconds
  }

  len(i: number): number {
    const p = this.parts?.[i]
    return this.durs[i] ?? (p?.durationMs ? p.durationMs / 1000 : 0)
  }

  /** Where piece `i` starts in the whole clip (seconds). */
  offset(i: number): number {
    let t = 0
    for (let j = 0; j < i; j++) t += this.len(j)
    return t
  }

  /** The length of every piece known so far: the whole clip once the last piece is in. */
  total(): number {
    const ps = this.parts
    return ps ? this.offset(ps.length) : 0
  }

  /** The element's spot as a spot in the whole clip (a clip in one file: the same). */
  whole(local: number): number {
    return this.parts ? this.offset(this.part) + local : local
  }

  /** The piece being heard and how far into it (0 to 1) second `cur` of the whole clip is; a clip in one file is piece 0. */
  place(cur: number, duration: number): { part: number; share: number } {
    const [start, len] = this.parts ? [this.offset(this.part), this.len(this.part)] : [0, duration]
    return { part: this.part, share: len > 0 ? Math.min(1, Math.max(0, (cur - start) / len)) : 0 }
  }

  /** Which piece holds second `t` of the whole clip, and where in it. Past what is known: the end of the last piece. */
  locate(t: number): { idx: number; local: number } {
    const ps = this.parts ?? []
    let start = 0
    for (let i = 0; i < ps.length; i++) {
      const len = this.len(i)
      if (len <= 0 || t < start + len || i === ps.length - 1) return { idx: i, local: Math.max(0, t - start) }
      start += len
    }
    return { idx: 0, local: 0 }
  }

  /** Where a saved spot starts the clip: in its piece; past what is made, the start of the last piece; no lengths yet, the top. */
  startAt(at: number): { idx: number; local: number } {
    const known = this.total()
    if (known <= 0) return { idx: 0, local: 0 }
    if (at > known) return { idx: (this.parts?.length ?? 1) - 1, local: 0 }
    return this.locate(at)
  }
}

/** The new list of pieces, keeping a known piece's source (it may have been asked back); null when the list shrank. */
export function mergeParts(known: AudioPart[], list: AudioPart[]): AudioPart[] | null {
  if (list.length < known.length) return null
  return list.map((p, i) => (known[i]?.mediaId === p.mediaId ? (known[i] as AudioPart) : p))
}
