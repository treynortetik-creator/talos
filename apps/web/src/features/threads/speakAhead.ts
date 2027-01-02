// Listen, ready before the tap. For the newest agent message on screen, and any message that has stayed on screen for a moment, the
// app asks the Mac for the whole audio without a tap (a first ask with `fresh: false`: the Mac makes it with a voice that costs
// nothing, or says it did not) and keeps the finished file in memory as a blob. The tap then plays it in the same task: no ask, no
// wait, no download. Nothing plays here, nothing shows here; a failure is simply "not ready" and the tap does what it always did.
// At most MAX_KEPT files are held (the oldest goes first, its blob is released), each for at most KEEP_MS. The
// one in the player stays, also paused: a seek or Play still reads from it.
import { type AttachmentRefT, SPEAK_POLL_MS, type SpeakMark } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'
import { isNativeShell } from '../../lib/native.ts'
import { getPlatform } from '../../lib/platform.ts'
import { audioPlayer } from './audioPlayer.ts'
import { mediaUrl } from './media.ts'

export type Prepared = {
  url: string
  ref: AttachmentRefT
  marks: SpeakMark[][] | undefined
  note: { chars?: number; total?: number; truncated?: boolean }
}

/** A message stays on screen this long before the app starts getting its audio. */
export const DWELL_MS = 400
const MAX_KEPT = 5
const MAX_ASKING = 2
/** The Mac's audio of a message is put away after 12 hours; a file held here is let go long before. */
const KEEP_MS = 10 * 60_000
const MAX_BYTES = 16 * 1024 * 1024
const MAX_ASKS = 40
/** Fetched ahead in an hour on this device, at most (kept over a reload). */
const HOUR_BYTES = 30 * 1024 * 1024
const HOUR_KEY = 'talos.listen.ahead'
/** Off Wi-Fi, a longer message than this is fetched only at the tap. */
const OFF_WIFI_CHARS = 1500

const kept = new Map<string, Prepared & { at: number }>()
const asking = new Map<string, AbortController>()

/** The browser says the connection is metered or slow: nothing is fetched before a tap. */
function thinLink(): boolean {
  const c = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  return Boolean(c?.saveData) || /(^|-)2g$/.test(c?.effectiveType ?? '')
}

/**
 * Wi-Fi or a cable, as far as this device can tell. Safari on an iPhone can't, so there it counts as mobile data. The iPhone app and a
 * computer can't either: there the hourly limit alone holds.
 */
function onWifi(): boolean {
  const type = (navigator as { connection?: { type?: string } }).connection?.type
  if (type) return type === 'wifi' || type === 'ethernet'
  return isNativeShell() || !(getPlatform().isIos() || /Android/.test(navigator.userAgent))
}

/** Counts `bytes` against this hour's limit; false when they no longer fit. */
function spend(bytes: number): boolean {
  const now = Date.now()
  let spent: [at: number, bytes: number][] = []
  try {
    spent = (JSON.parse(localStorage.getItem(HOUR_KEY) ?? '[]') as typeof spent).filter(([at]) => now - at < 3600_000)
  } catch {
    // unreadable: counted from now
  }
  if (spent.reduce((n, [, b]) => n + b, bytes) > HOUR_BYTES) return false
  try {
    localStorage.setItem(HOUR_KEY, JSON.stringify([...spent, [now, bytes]]))
  } catch {
    return false // what can't be counted is not fetched
  }
  return true
}

const inPlayer = (p: Prepared): boolean => audioPlayer.state().src === p.url

function release(id: string): void {
  const p = kept.get(id)
  if (p) URL.revokeObjectURL(p.url)
  kept.delete(id)
}

/** The audio of this message, when it was fetched before the tap and is still fresh. `old`: one past its time will do (the Mac is away). */
export function preparedFor(id: string, old = false): Prepared | undefined {
  const p = kept.get(id)
  if (!p) return undefined
  if (old || Date.now() - p.at <= KEEP_MS || inPlayer(p)) return p
  release(id)
  return undefined
}

/** It could not be played: the next tap must not meet it again. */
export const dropPrepared = release

/** A tap began (or the message went away): what is still being fetched for it stops. */
export function stopPreparing(id: string): void {
  asking.get(id)?.abort()
  asking.delete(id)
}

/** Sign-out: everything held is let go. */
export function forgetPrepared(): void {
  for (const id of [...asking.keys()]) stopPreparing(id)
  for (const id of [...kept.keys()]) release(id)
}

const nap = (ms: number, signal: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true })
  })

/** Gets the whole audio of one message into memory, quietly. Call only when `speak` is available and the Mac is there. */
export async function prepare(client: TalosClient, m: { id: string; thread_id: string }): Promise<void> {
  const speak = client.speak
  if (!speak || kept.has(m.id) || asking.has(m.id) || asking.size >= MAX_ASKING || thinLink()) return
  const ctl = new AbortController()
  asking.set(m.id, ctl)
  try {
    for (let i = 0; i < MAX_ASKS && !ctl.signal.aborted; i++) {
      const a = await speak.request({ messageId: m.id, threadId: m.thread_id, fresh: false })
      if (ctl.signal.aborted || a.state === 'failed') return
      if (a.state === 'ready') {
        if (!onWifi() && (a.chars ?? Number.POSITIVE_INFINITY) > OFF_WIFI_CHARS) return
        if (a.media.size > MAX_BYTES || !spend(a.media.size)) return
        const res = await fetch(`${mediaUrl(a.media.media_id)}?c=2`, { signal: ctl.signal })
        const size = Number(res.headers.get('content-length') ?? 0)
        if (!res.ok || size > MAX_BYTES) return
        const blob = await res.blob()
        if (ctl.signal.aborted || blob.size === 0 || blob.size > MAX_BYTES) return
        for (const [id, p] of kept) if (kept.size >= MAX_KEPT && !inPlayer(p)) release(id)
        kept.set(m.id, {
          url: URL.createObjectURL(blob),
          ref: a.media,
          marks: a.parts ? undefined : a.marks, // the marks of a message read in pieces belong to the pieces, not to this file
          note: {
            ...(a.chars !== undefined ? { chars: a.chars } : {}),
            ...(a.totalChars !== undefined ? { total: a.totalChars } : {}),
            ...(a.truncated !== undefined ? { truncated: a.truncated } : {}),
          },
          at: Date.now(),
        })
        return
      }
      await nap(SPEAK_POLL_MS, ctl.signal)
    }
  } catch {
    // not ready is not an error: the tap makes it as before
  } finally {
    if (asking.get(m.id) === ctl) asking.delete(m.id)
  }
}
