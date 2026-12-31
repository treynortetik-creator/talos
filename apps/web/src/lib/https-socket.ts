// The live connection over plain HTTPS, for a network that blocks WebSockets (#2320; the relay's side is core/http-link.ts).
// It looks like a WebSocket, so the rest of the client works as it does on one: the same hello, frames, order and close codes.
// One request at a time carries what is sent, and one waits for what comes in. Each has a number, so one that is tried again
// after a blip counts once at the relay.
import { MAX_FRAME_BYTES, webRoutes as routes } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import { endReasonOf, type Http, HttpError, sessionOver } from './http.ts'
import { utf8 } from './socket-constants.ts'

/** Longer than the relay holds a request for news (20 s), with time for a slow answer. */
const REQUEST_MS = 45_000
/** A request cut off by a blip is tried again after these waits; the relay keeps the link that long. */
const AGAIN_MS = [1_000, 2_000]
/** The relay's limit on frames in one request. */
const BATCH = 100

export class HttpsSocket {
  readyState = 0
  bufferedAmount = 0
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: { code: number; reason: string }) => void) | null = null
  onerror: (() => void) | null = null
  private id = ''
  private waiting: { text: string; bytes: number }[] = []
  private sending = false
  private sent = 0
  private polls = new AbortController()

  constructor(private http: Http) {
    void this.run()
  }

  send(text: string) {
    if (this.readyState === 0) throw new DOMException('still connecting', 'InvalidStateError')
    if (this.readyState !== 1) return
    const bytes = utf8.encode(text).length
    this.waiting.push({ text, bytes })
    this.bufferedAmount += bytes
    void this.flush()
  }

  /** What was sent before still goes out, as on a WebSocket; nothing more comes in. */
  close() {
    if (this.readyState >= 2) return
    this.readyState = 2
    this.polls.abort()
    if (this.id) void this.flush()
    else this.end(1006)
  }

  private end(code: number, reason = '') {
    if (this.readyState === 3) return
    this.readyState = 3
    this.polls.abort()
    queueMicrotask(() => this.onclose?.({ code, reason }))
  }

  /** The relay's own word on an ended session closes this like the socket's 4401; anything else, a proxy's 401 too, is a lost connection. */
  private lost(e: unknown) {
    if (e instanceof HttpError && sessionOver(e.status, e.body)) this.end(4401, endReasonOf(e.body) ?? '')
    else this.end(1006)
  }

  private async post(path: string, body: unknown, waits: number[], stop?: AbortSignal): Promise<Response> {
    for (let i = 0; ; i++) {
      const late = new AbortController()
      const cut = () => late.abort()
      const timer = setTimeout(cut, REQUEST_MS)
      stop?.addEventListener('abort', cut)
      try {
        const res = await this.http.request('POST', path, body, { cache: 'no-store', signal: late.signal })
        const text = res.status === 204 ? null : await res.text() // read here: a cut in the middle of the answer is a blip too
        return new Response(text, { status: res.status })
      } catch (e) {
        const wait = waits[i]
        // an answer that is not a gateway's "not now" is final: the relay said no, or a proxy did
        const blip = e instanceof HttpError ? e.status >= 502 && e.status <= 504 : !(e instanceof TalosClientError)
        if (!blip || wait === undefined || stop?.aborted || this.readyState === 3) throw e
        await new Promise<void>((r) => setTimeout(r, wait))
        if (stop?.aborted) throw e
      } finally {
        clearTimeout(timer)
        stop?.removeEventListener('abort', cut)
      }
    }
  }

  private async run() {
    try {
      const res = await this.post('/api/link', {}, [])
      this.id = routes.appLinkOpen.res.parse(await res.json()).id // a sign-in page is no link
      if (this.readyState !== 0) return // closed meanwhile: the relay lets go of a link that says no hello
      this.readyState = 1
      this.onopen?.()
      for (let n = 1; this.readyState === 1; n++) {
        const got = await this.post('/api/link/poll', { id: this.id, n }, AGAIN_MS, this.polls.signal)
        const { frames, close } = routes.appLinkPoll.res.parse(await got.json())
        for (const data of frames) {
          if (this.readyState !== 1) return
          this.onmessage?.({ data })
          await null // each frame is its own event, as on a socket
        }
        if (close && this.readyState === 1) this.end(close.code, close.reason)
      }
    } catch (e) {
      if (this.readyState < 2) this.lost(e)
    }
  }

  private async flush() {
    if (this.sending || !this.id) return
    this.sending = true
    try {
      for (;;) {
        const closing = this.readyState === 2
        if (this.readyState === 3 || (this.waiting.length === 0 && !closing)) return
        let bytes = 0
        let count = 0
        for (const f of this.waiting) {
          if (count > 0 && (count === BATCH || bytes + f.bytes > MAX_FRAME_BYTES)) break
          bytes += f.bytes
          count++
        }
        const frames = this.waiting.slice(0, count).map((f) => f.text)
        const last = closing && count === this.waiting.length
        const body = { id: this.id, n: ++this.sent, frames, ...(last ? { close: true } : {}) }
        const took = await this.post('/api/link/send', body, AGAIN_MS)
        if (took.status !== 204) throw new Error('not the relay') // a sign-in page answers 200 to anything
        this.waiting.splice(0, count)
        this.bufferedAmount -= bytes
        if (last) return this.end(1000)
      }
    } catch (e) {
      this.lost(e)
    } finally {
      this.sending = false
    }
  }
}
