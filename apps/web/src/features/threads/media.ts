import { type AttachmentRefT, RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { type TalosClient, useTalosClient } from '../../lib/client.ts'
import { netConnection } from '../../lib/socket-network.ts'
import type { SocketClient } from '../../lib/socketClient.ts'

export const mediaUrl = (id: string) => `/media/${id}`
/** `size` rides in the link: when the relay dropped the file, a 410 carries no Content-Length to scale the wait for the Mac. */
export const pdfViewerUrl = (id: string, size?: number) =>
  size !== undefined && Number.isSafeInteger(size) && size > 0 ? `/pdf/${id}?size=${size}` : `/pdf/${id}`
export const mediaPageUrl = (id: string) => `/media/${id}/page`
/** An MCP app view's pinned HTML, served with its own CSP header (M3.5). Previews use `/page`; never mix them. */
export const mediaAppUrl = (id: string) => `/media/${id}/app`

/**
 * Chromium keeps a bare 410 forever, and browsers already holding one for `/media/:id` or `/media/:id/page` (from before the
 * relay said `no-store`) would answer every probe from that cache without asking the relay. A query string is a different
 * cache entry, so every URL the app loads or probes carries this; the relay ignores it.
 */
const CACHE_GEN = 'c=2'
const bust = (url: string, r?: number) => `${url}?${CACHE_GEN}${r ? `&r=${r}` : ''}`
/** A media URL as every link and probe must carry it (the cache-buster above). */
export const mediaHref = (url: string): string => bust(url)

/**
 * How long we wait for the Mac to send an old file back, before the file's size is known: the base. A Mac that has
 * the file but cannot send it, or does not have it, now says so at once (an `error{ref}` for the ask); silence for this long
 * (a Mac that went away mid-ask) is still shown as a failure the owner can retry.
 */
export const MEDIA_FETCH_TIMEOUT_MS = 20_000
/** The Mac may spend 15 s + 2 s per MB putting a file on the relay (bridge/relay-http.ts), so a big file waits longer. */
export const fetchTimeoutFor = (size: number | undefined): number =>
  MEDIA_FETCH_TIMEOUT_MS + 2_000 * Math.ceil((size ?? 0) / 1_048_576)
/** Up to this size a document preview loads by itself, and a file opened in Files is asked back from the Mac at once. */
export const AUTO_REHYDRATE_MAX_BYTES = 5 * 1024 * 1024

/** Only act on a data-saving preference the browser reports. The iPhone shell reports connectivity alone. */
export function savingData(): boolean {
  const connection = netConnection() as { saveData?: boolean } | undefined
  return (
    connection?.saveData === true ||
    (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-data: reduce)').matches)
  )
}

/**
 * The Mac (or the relay: it is offline) refused a `media.fetch` for this file. The socket client re-emits the `error` frame
 * with the `media_id` of the ask, so the chip fails now instead of after its timeout. Does nothing on a client without it.
 */
export function onMediaFetchFailed(
  client: TalosClient,
  mediaId: string,
  cb: (removed: boolean, code: string) => void,
): () => void {
  return client.onFrame('error', (f) => {
    if ((f as { media_id?: unknown }).media_id !== mediaId) return
    // removed under the owner's storage setting: remembered with its day count, and said as that, not as a failure
    const removed = (f as { code?: unknown }).code === 'media_removed'
    if (removed) {
      const days = /after (\d+) days/.exec(String((f as { message?: unknown }).message ?? ''))?.[1]
      removedAfter.set(mediaId, days ? Number(days) : null)
    }
    cb(removed, f.code)
  })
}

/** Files the Mac removed under the owner's storage setting, with the setting's day count when it said it. */
const removedAfter = new Map<string, number | null>()
export const removedAfterDays = (mediaId: string): number | null | undefined => removedAfter.get(mediaId)

/** The Mac has the file, but the relay has no room for it (#2327): the owner is told that, not that the Mac is offline. */
export const isRelayFull = (code: unknown): boolean => code === RELAY_STORAGE_LOW.error

/** Asks the Mac for a file past the relay buffer. Does nothing on a client that cannot (the fake one). */
function askMac(client: unknown, mediaId: string): void {
  if (client && typeof client === 'object' && 'fetchMedia' in client) (client as SocketClient).fetchMedia(mediaId)
}

/** Where an attachment stands in the timeline (NearView.tsx): `near` the view now, `seen` near it at least once. Anywhere else both hold. */
export const NearContext = createContext({ near: true, seen: true })

/** How long one question to the relay may take, and the pause before asking again when it gave no answer. */
export const RELAY_CHECK_MS = 5_000

/** The relay's word on one URL: it has the file (2xx) or not (410/404). `undefined`: no network, no answer in time, a server error. */
export async function relayAnswer(url: string, signal?: AbortSignal, request = fetch): Promise<Response | undefined> {
  const ac = new AbortController()
  const stop = () => ac.abort()
  signal?.addEventListener('abort', stop)
  const timer = setTimeout(stop, RELAY_CHECK_MS)
  try {
    const res = await request(url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal: ac.signal })
    return res.ok || res.status === 410 || res.status === 404 ? res : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

/** Whether the relay still holds a file, asked once. `undefined`: it did not say (no network, no answer in time, a server error). */
export async function relayHolds(mediaId: string, signal?: AbortSignal): Promise<boolean | undefined> {
  const res = await relayAnswer(bust(mediaUrl(mediaId)), signal)
  return res === undefined ? undefined : res.ok
}

// One check per URL for both the preview and Share, including retries. Keep /page separate: its access rules differ.
type Answer = (res: Response | undefined) => void
const probes = new Map<string, ReturnType<typeof probeRelay>>()
/** The pause between tries doubles up to this, so a file still comes back by itself after a long outage. */
const RELAY_CHECK_MAX_MS = 60_000

/** Asks until the relay answers: never while the page is hidden, and at once when it is shown again or the network is back. */
function probeRelay(url: string) {
  const listeners = new Set<Answer>()
  const ac = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let busy = false
  let misses = 0
  async function run() {
    if (busy || ac.signal.aborted) return
    clearTimeout(timer)
    // navigator.onLine is not asked: a server on this same Mac answers without internet
    if (document.visibilityState === 'hidden') return
    busy = true
    const res = await relayAnswer(url, ac.signal)
    busy = false
    if (ac.signal.aborted) return
    if (res) stop()
    else timer = setTimeout(run, Math.min(RELAY_CHECK_MAX_MS, RELAY_CHECK_MS * 2 ** misses++))
    for (const answer of [...listeners]) answer(res)
  }
  const again = () => {
    misses = 0
    void run()
  }
  function stop() {
    if (ac.signal.aborted) return
    probes.delete(url)
    ac.abort()
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', again)
    window.removeEventListener('online', again)
  }
  document.addEventListener('visibilitychange', again)
  window.addEventListener('online', again)
  return { listeners, run, stop }
}

/** Every answer goes to `answer`: `undefined` for each miss, then the relay's word. Returns what stops listening. */
function askRelay(url: string, answer: Answer) {
  const probe = probes.get(url) ?? probeRelay(url)
  probes.set(url, probe)
  probe.listeners.add(answer)
  void probe.run()
  return () => {
    probe.listeners.delete(answer)
    if (!probe.listeners.size) probe.stop()
  }
}

type MediaSrcState = 'ok' | 'fetching' | 'failed' | 'removed' | 'unopened'

/**
 * Loads a file from the relay, and from the Mac once the relay dropped it. A load error says nothing about why, so the relay
 * is asked, and only its answer decides:
 * - it dropped the file (410, or 404 once the row is gone too): `media.fetch`, `fetching`, and a new load on `media.ready`
 *   (spec 3.4). `failed` if the Mac does not answer in time, refuses, or the relay has no file after the Mac sent it.
 * - it holds the file: load once more (the first load may have hit a blip). A second error is `unopened`: this browser cannot
 *   draw it (a HEIC, a damaged image), and another upload would not help, so the Mac is not asked.
 * - no answer: `unopened`, and the relay is asked again until it answers, so the file comes back when the network does.
 * `retry` starts over from the relay.
 */
export function useMediaSrc(
  att: AttachmentRefT,
  timeoutMs: number = fetchTimeoutFor(att.size),
): {
  src: string
  onError: () => void
  onLoad: () => void
  failed: boolean
  state: MediaSrcState
  /** With `failed`: the relay has no room for the file (`isRelayFull`). */
  relayFull: boolean
  retry: () => void
} {
  const client = useTalosClient()
  const [gen, setGen] = useState(0)
  const [state, setState] = useState<MediaSrcState>(() => (removedAfter.has(att.media_id) ? 'removed' : 'ok'))
  const [relayFull, setRelayFull] = useState(false)
  const loaded = useRef(false)
  const asked = useRef(false)
  const sentBack = useRef(false)
  const reloaded = useRef(false)
  /** The question to the relay that is out, for the current URL. A new URL or a good load aborts it. */
  const check = useRef<(() => void) | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clear = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = undefined
    check.current?.()
    check.current = undefined
  }, [])
  const load = useCallback(() => {
    clear()
    setRelayFull(false)
    setState('ok')
    setGen((b) => b + 1)
  }, [clear])
  const ask = useCallback(() => {
    clear()
    asked.current = true
    setRelayFull(false)
    setState('fetching')
    askMac(client, att.media_id)
    timer.current = setTimeout(() => setState('failed'), timeoutMs)
  }, [client, att.media_id, timeoutMs, clear])
  useEffect(() => {
    const off = client.onFrame('media.ready', (f) => {
      if (f.media_id !== att.media_id || loaded.current) return
      sentBack.current = true
      load()
    })
    const offFail = onMediaFetchFailed(client, att.media_id, (removed, code) => {
      if (!asked.current || loaded.current) return
      clear()
      setRelayFull(isRelayFull(code))
      setState(removed ? 'removed' : 'failed')
    })
    return () => {
      off()
      offFail()
      clear()
    }
  }, [client, att.media_id, clear, load])
  const onError = useCallback(() => {
    if (check.current || (asked.current && !sentBack.current)) return // already finding out, or waiting for the Mac
    let answered = true
    check.current = askRelay(bust(mediaUrl(att.media_id)), (res) => {
      if (!res) {
        answered = false
        setState('unopened')
        return
      }
      check.current = undefined
      if (res.ok) {
        if (answered && reloaded.current) return setState('unopened')
        reloaded.current = true
        load()
      } else if (sentBack.current) setState('failed')
      else ask()
    })
  }, [ask, load, att.media_id])
  const onLoad = useCallback(() => {
    // A manual GET may recover before an earlier request to the Mac finishes.
    loaded.current = true
    clear()
    setState('ok')
  }, [clear])
  const retry = useCallback(() => {
    loaded.current = false
    asked.current = false
    sentBack.current = false
    reloaded.current = false
    load()
  }, [load])
  return {
    src: client.previewUrl?.(att.media_id) ?? bust(mediaUrl(att.media_id), gen),
    onError,
    onLoad,
    failed: state !== 'ok',
    state,
    relayFull,
    retry,
  }
}

/** The file's name in a `Content-Disposition` header, as the relay writes it: the encoded name, else the plain one. */
export function fileNameFrom(disposition: string | null): string | undefined {
  // the relay writes the encoded name last; anchored there, a plain name that looks like one is not taken for it
  const encoded = /;\s*filename\*=UTF-8''([^;\s"]+)\s*$/i.exec(disposition ?? '')?.[1]
  if (encoded) {
    try {
      return decodeURIComponent(encoded)
    } catch {} // not valid percent-encoding: use the plain name
  }
  return /filename="([^"]+)"/i.exec(disposition ?? '')?.[1]
}

export type GateState = 'checking' | 'ready' | 'gone' | 'fetching' | 'failed' | 'removed' | 'unopened'

/**
 * For attachments the browser loads without telling us how it went (a download link, a sandboxed page): probe the URL with
 * HEAD. A 410 (the relay dropped its copy) or a 404 (it dropped the row, which history kept forever outlives) means the
 * file may still be on the Mac. Wait in `gone` until a tap calls `load()`, then probe again on `media.ready`. `autoAsk` is for
 * a file the owner has just opened: that was the tap, so the Mac is asked at once. Silence for
 * `timeoutMs`, a second miss or the Mac's refusal is `failed`. A relay that gives no answer (no network, a server error) says
 * nothing about the file: `unopened`, and it is asked again until it answers. `retry` starts over. Never `ready` until the
 * file is there.
 * In the timeline nothing is asked until the attachment has been near the view (`NearContext`): it stays `checking`.
 * `url` is the URL to load once `ready`: it carries the cache-buster, so use it for the link or frame too.
 */
export function useMediaGate(
  att: Pick<AttachmentRefT, 'media_id' | 'size'>,
  path: string,
  timeoutMs: number = fetchTimeoutFor(att.size),
  autoAsk = false,
): {
  state: GateState
  relayFull: boolean
  retry: () => void
  load: () => void
  url: string
  bytes?: number
  name?: string
} {
  const client = useTalosClient()
  const [state, setState] = useState<GateState>('checking')
  /** With `failed`: the relay has no room for the file (`isRelayFull`). */
  const [relayFull, setRelayFull] = useState(false)
  const [attempt, setAttempt] = useState(0)
  /** The file's size from the probe's `Content-Length`, for a caller that was not told it. */
  const [bytes, setBytes] = useState<number>()
  /** The file's name from the same probe, for a page opened with only the file's id. */
  const [name, setName] = useState<string>()
  const asked = useRef(false)
  /** Waiting for a tap or for the relay: another chip for the same file may ask, and its `media.ready` is ours to re-probe on too. */
  const idle = useRef(false)
  idle.current = state === 'gone' || state === 'unopened'
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const url = bust(path)
  const { seen } = useContext(NearContext)
  const clear = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = undefined
  }, [])
  const startAsk = useCallback(() => {
    asked.current = true
    setRelayFull(false)
    setState('fetching')
    askMac(client, att.media_id)
    clear()
    timer.current = setTimeout(() => setState('failed'), timeoutMs)
  }, [client, att.media_id, timeoutMs, clear])
  useEffect(() => {
    const off = client.onFrame('media.ready', (f) => {
      if (f.media_id !== att.media_id || !(asked.current || idle.current)) return
      clear()
      setRelayFull(false)
      setState('checking')
      setAttempt((a) => a + 1)
    })
    const offFail = onMediaFetchFailed(client, att.media_id, (removed, code) => {
      if (!asked.current) return
      clear()
      setRelayFull(isRelayFull(code))
      setState(removed ? 'removed' : 'failed')
    })
    return () => {
      off()
      offFail()
      clear()
    }
  }, [client, att.media_id, clear])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-runs the probe
  useEffect(() => {
    if (!seen) return
    return askRelay(url, (res) => {
      if (!res) {
        clear()
        setState('unopened')
      } else if (res.ok) {
        asked.current = false
        const length = Number(res.headers.get('content-length'))
        setBytes(Number.isFinite(length) && length > 0 ? length : undefined)
        setName(fileNameFrom(res.headers.get('content-disposition')))
        setState('ready')
      } else if (asked.current) {
        clear()
        setState('failed')
      } else if (autoAsk && !savingData()) startAsk()
      else setState('gone')
    })
  }, [seen, attempt, url, autoAsk, startAsk, clear])
  const retry = useCallback(() => {
    if (asked.current && state === 'failed') return startAsk()
    asked.current = false
    clear()
    setRelayFull(false)
    setState('checking')
    setAttempt((a) => a + 1)
  }, [clear, startAsk, state])
  return { state, relayFull, retry, load: startAsk, url, bytes, name }
}

/** A previously opened preview can still be on screen after its relay copy expired. */
export function restoreForSharing(client: TalosClient, att: AttachmentRefT): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer)
      off()
      offFail()
      if (ok) resolve()
      else reject(new Error('media unavailable'))
    }
    const timer = setTimeout(() => finish(false), fetchTimeoutFor(att.size))
    const off = client.onFrame('media.ready', (f) => {
      if (f.media_id === att.media_id) finish(true)
    })
    const offFail = onMediaFetchFailed(client, att.media_id, () => finish(false))
    askMac(client, att.media_id)
  })
}
