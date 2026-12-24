// The stall limit every upload goes through (the composer, the share page, the Files pane, a problem report's picture).
import type { AttachmentRefT } from '@talos-app/protocol'
import { type TalosClient, TalosClientError, type UploadMeta } from './client.ts'

/**
 * An upload with no progress for this long gives up, so an answer that never comes (a relay hiccup, a dropped connection, a
 * request the network lost) cannot hold the screen that waits for it (the owner, 2026-11-20). Every progress report starts
 * the wait again, so a large file on a slow link is never cut off while it is still moving.
 */
export const UPLOAD_STALL_MS = 30_000
/**
 * Progress counts bytes the phone has handed to its network stack, not bytes the relay has: at 100% a few megabytes can
 * still be queued on a slow uplink, with no progress event while they drain. So once progress reaches 100% the wait for the
 * answer grows with the file (up to 8 MB of it, at 50 KB/s), on top of the stall time. A 4 MB photo waits about 1 min 54 s.
 */
export function answerWaitMs(size: number): number {
  return UPLOAD_STALL_MS + Math.round((Math.min(size, 8 * 1024 * 1024) / 50_000) * 1000)
}

/** The upload stopped moving and was given up. */
export class UploadStalledError extends TalosClientError {
  constructor() {
    super('internal', 'The upload got no answer. Check your connection and try again.')
    this.name = 'UploadStalledError'
  }
}

let sessionEnds = 0
/** A session end: an upload started before it is not sent again, because a new try would go out as whoever signs in next. */
export const stopUploadRetries = (): void => {
  sessionEnds++
}

/**
 * `client.uploadMedia` with the stall limit: rejects with `UploadStalledError`. An upload that went silent part way is sent
 * once more first: after a short network cut the old connection can stay silent long after the network is back, and a new
 * request gets through (#2472). One that never moved, or whose bytes were all handed over (the relay may have it already,
 * and would store it twice), is not.
 */
export async function uploadWithStallLimit(
  client: Pick<TalosClient, 'uploadMedia'>,
  blob: Blob,
  meta: UploadMeta,
): Promise<AttachmentRefT> {
  const startedIn = sessionEnds
  let sent = 0
  const onProgress = (f: number) => {
    sent = f
    meta.onProgress?.(f)
  }
  try {
    return await uploadOnce(client, blob, { ...meta, onProgress })
  } catch (e) {
    const partWay = sent > 0 && sent < 1
    if (!(e instanceof UploadStalledError) || !partWay || meta.signal?.aborted || startedIn !== sessionEnds) throw e
    return uploadOnce(client, blob, meta)
  }
}

/**
 * One try: gives up with `UploadStalledError` and cancels the request when it stalls. The wait is raced as
 * well as signalled, so an upload that ignores its signal cannot hold the caller. `onProgress` is always passed on, even
 * when the caller has none: without it the client uses a plain fetch, which reports nothing, and the limit would then bound
 * the whole upload instead of a stall.
 */
async function uploadOnce(
  client: Pick<TalosClient, 'uploadMedia'>,
  blob: Blob,
  meta: UploadMeta,
): Promise<AttachmentRefT> {
  const ctl = new AbortController()
  const cancel = () => ctl.abort()
  if (meta.signal?.aborted) cancel()
  else meta.signal?.addEventListener('abort', cancel, { once: true })
  let over = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let giveUp: (e: Error) => void = () => {}
  const stall = new Promise<never>((_, reject) => {
    giveUp = reject
  })
  const arm = (ms: number) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      over = true
      giveUp(new UploadStalledError()) // before the abort, so the caller hears "stalled" and not "cancelled"
      ctl.abort()
    }, ms)
  }
  arm(UPLOAD_STALL_MS)
  try {
    return await Promise.race([
      stall,
      client.uploadMedia(blob, {
        ...meta,
        signal: ctl.signal,
        onProgress: (f) => {
          if (over) return // a late report must not start the wait again
          arm(f >= 1 ? answerWaitMs(blob.size) : UPLOAD_STALL_MS)
          meta.onProgress?.(f)
        },
      }),
    ])
  } finally {
    over = true
    clearTimeout(timer)
    meta.signal?.removeEventListener('abort', cancel)
  }
}
