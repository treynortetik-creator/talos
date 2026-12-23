// Opening a file from the Files sheet. A row is a plain link (a page opens its own sandboxed /page, anything else the file),
// so the browser opens it on the tap itself, as the timeline's file links do; audio plays in the message player. Every URL carries
// the media cache-buster (media.ts), as the timeline's do. The relay keeps a file's bytes for a while only: rows older than
// that are checked once (HEAD, a few at a time). One the relay no longer has is asked back from the Mac (media.fetch, then
// media.ready), at once when it is small, as the timeline does, so it opens on one tap like any other; a big one waits for
// a tap ("get it from your Mac"). A file the Mac removed (Settings, Storage) is never asked for.
import { type SentFileT, sentFileType } from '@talos-app/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { useRelayLimits } from '../health/limits.ts'
import { open as openInPlayer } from '../threads/audioPlayer.ts'
import {
  AUTO_REHYDRATE_MAX_BYTES,
  fetchTimeoutFor,
  isRelayFull,
  mediaHref,
  mediaPageUrl,
  mediaUrl,
} from '../threads/media.ts'
import { rowKey } from './sentLogic.ts'

/** The relay keeps a file this long when it has not said otherwise (BUFFER_DAYS, from /api/status): younger rows are taken to be there and are not checked. */
export const RELAY_KEEPS_MS = 6 * 86_400_000
/** How many old rows are checked at once. */
const PROBES_AT_ONCE = 4

/** Per row: not on the relay (ask the Mac), being asked back, failed (`full`: the relay has no room for it), or removed for good (the Mac said media_removed: no retry). No state: a link. */
export type OpenState = 'gone' | 'fetching' | 'failed' | 'full' | 'removed'

export const urlFor = (f: SentFileT): string =>
  mediaHref(sentFileType(f.file) === 'pages' ? mediaPageUrl(f.file.media_id) : mediaUrl(f.file.media_id))
export const isAudio = (f: SentFileT): boolean => sentFileType(f.file) === 'audio'

async function there(url: string, signal?: AbortSignal): Promise<boolean | null> {
  try {
    const r = await fetch(url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal })
    if (r.ok) return true
    return r.status === 410 || r.status === 404 ? false : null // anything else: not known, left as a link
  } catch {
    return null
  }
}

type Restore = 'ok' | 'removed' | 'full' | 'failed'

export function useOpenSent(files: SentFileT[]) {
  const client = useTalosClient()
  const [states, setStates] = useState<Record<string, OpenState>>({})
  const probed = useRef(new Set<string>())
  const live = useRef(true)
  const inflight = useRef(new Map<string, Promise<Restore>>()) // one restore per media ID; every row naming it shares the result
  const waits = useRef(new Set<() => void>()) // pending fromMac waits, ended when the list closes
  useEffect(() => {
    live.current = true // set here too: StrictMode runs the cleanup once and mounts again
    const pending = waits.current
    return () => {
      live.current = false
      for (const cancel of [...pending]) cancel()
    }
  }, [])
  const setState = useCallback((key: string, s: OpenState | null) => {
    if (!live.current) return
    setStates((o) => {
      const { [key]: _old, ...rest } = o
      return s ? { ...rest, [key]: s } : rest
    })
  }, [])

  /** Ask the Mac to put the file back on the relay: 'ok' once it says it is there, 'removed' if it says it is gone for good, 'full' if the relay has no room. */
  const fromMac = useCallback(
    (f: SentFileT) => {
      const shared = inflight.current.get(f.file.media_id)
      if (shared) return shared
      const p = new Promise<Restore>((resolve) => {
        const c = client as Partial<SocketClient>
        if (typeof c.fetchMedia !== 'function') return resolve('failed')
        let done = false
        const end = (ok: Restore) => {
          if (done) return
          done = true
          clearTimeout(t)
          off()
          offErr()
          waits.current.delete(cancel)
          resolve(ok)
        }
        const off = client.onFrame('media.ready', (m) => m.media_id === f.file.media_id && end('ok'))
        const offErr = client.onFrame(
          'error',
          (e) =>
            (e as { media_id?: unknown }).media_id === f.file.media_id &&
            end(e.code === 'media_removed' ? 'removed' : isRelayFull(e.code) ? 'full' : 'failed'),
        )
        const t = setTimeout(() => end('failed'), fetchTimeoutFor(f.file.size))
        const cancel = () => end('failed')
        waits.current.add(cancel)
        c.fetchMedia(f.file.media_id)
      }).finally(() => inflight.current.delete(f.file.media_id))
      inflight.current.set(f.file.media_id, p)
      return p
    },
    [client],
  )

  /** A row the relay no longer has: ask the Mac; a link again once it is back. */
  const getBack = useCallback(
    async (f: SentFileT): Promise<boolean> => {
      const key = rowKey(f)
      setState(key, 'fetching')
      const r = await fromMac(f)
      if (!live.current) return false // the list closed while waiting: no follow-up check
      if (r === 'removed' || r === 'full') {
        setState(key, r)
        return false
      }
      const ok = r === 'ok' && (await there(urlFor(f))) === true
      setState(key, ok ? null : 'failed')
      return ok
    },
    [fromMac, setState],
  )

  // old rows: is the relay still holding them? Checked once each, a few at a time; a small one it lost is asked back now.
  // A longer list (Show more) checks only its new rows; checks under way finish. Leaving the sheet stops them all.
  const [ac] = useState(() => new AbortController())
  useEffect(() => () => ac.abort(), [ac])
  const { bufferDays } = useRelayLimits()
  const keepsMs = bufferDays !== undefined ? bufferDays * 86_400_000 : RELAY_KEEPS_MS
  useEffect(() => {
    const old = files.filter(
      (f) => !f.removed && !probed.current.has(rowKey(f)) && Date.now() - Date.parse(f.created_at) > keepsMs,
    )
    let i = 0
    const next = async (): Promise<void> => {
      const f = old[i++]
      if (!f || ac.signal.aborted || !live.current) return
      if (probed.current.has(rowKey(f))) return next() // taken by a worker of an earlier list
      probed.current.add(rowKey(f))
      const found = await there(urlFor(f), ac.signal)
      if (ac.signal.aborted) return
      if (found === false) {
        if (f.file.size <= AUTO_REHYDRATE_MAX_BYTES) await getBack(f)
        else setState(rowKey(f), 'gone')
      }
      return next()
    }
    for (let k = 0; k < PROBES_AT_ONCE; k++) void next()
  }, [files, setState, getBack, ac, keepsMs])

  /** Audio plays in the message player (a file the relay lost is asked back first). */
  const play = useCallback(
    async (f: SentFileT) => {
      if (f.removed) return
      const st = states[rowKey(f)]
      if (st === 'removed') return
      if ((st === 'gone' || st === 'failed' || st === 'full') && !(await getBack(f))) return
      openInPlayer(
        {
          key: `${f.message_id}:${f.file.media_id}`,
          mediaId: f.file.media_id,
          title: f.file.name,
          mime: f.file.mime,
          size: f.file.size,
          ...(f.file.duration_ms ? { durationMs: f.file.duration_ms } : {}),
        },
        urlFor(f),
      )
    },
    [states, getBack],
  )

  return { states, getBack, play }
}
