// A small client of Chrome's DevTools protocol over the runtime's own WebSocket: requests answered by id, events handed to
// listeners, and sessions on a target by their id (`Target.attachToTarget` with `flatten: true`). Only ever this computer: an
// address that is not loopback is refused. Nothing sent or received is logged here, and an error carries the method's name only,
// never Chrome's words or the parameters (they can hold what the owner typed).
import { type Clock, realClock } from '../clock.ts'

export type CdpEvent = { method: string; params: Record<string, unknown>; sessionId?: string }

export type Cdp = {
  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<T>
  /** Every event, of the browser and of every session. */
  on(fn: (e: CdpEvent) => void): void
  /** Said once, when the connection ends for any reason but this side's `close()`. */
  onClose(fn: () => void): void
  close(): void
}

export const CDP_TIMEOUT_MS = 15_000

/** A DevTools address of a browser on this computer, as Chrome writes it. */
export const LOOPBACK_BROWSER_URL = /^ws:\/\/127\.0\.0\.1:(\d{1,5})\/devtools\/browser\/[A-Za-z0-9-]{1,128}$/

type Waiting = {
  method: string
  sessionId: string | undefined
  resolve(v: unknown): void
  reject(e: Error): void
  timer: unknown
}

export function connectCdp(url: string, o: { clock?: Clock; timeoutMs?: number } = {}): Promise<Cdp> {
  const clock = o.clock ?? realClock
  const timeout = o.timeoutMs ?? CDP_TIMEOUT_MS
  if (!LOOPBACK_BROWSER_URL.test(url)) return Promise.reject(new Error('not a browser on this computer'))
  return new Promise<Cdp>((resolve, reject) => {
    const ws = new WebSocket(url)
    const waiting = new Map<number, Waiting>()
    const listeners: Array<(e: CdpEvent) => void> = []
    const closers: Array<() => void> = []
    let nextId = 0
    let open = false
    let closed = false
    const openTimer = clock.setTimeout(() => {
      ws.close()
      reject(new Error('the browser did not answer'))
    }, timeout)

    const end = (told: boolean) => {
      if (closed) return
      closed = true
      for (const w of waiting.values()) {
        clock.clearTimeout(w.timer)
        w.reject(new Error(`${w.method}: the browser connection closed`))
      }
      waiting.clear()
      if (told) for (const fn of closers) fn()
    }

    const drop = (session: unknown) => {
      for (const [id, w] of waiting) {
        if (w.sessionId === undefined || w.sessionId !== session) continue
        waiting.delete(id)
        clock.clearTimeout(w.timer)
        w.reject(new Error(`${w.method}: the tab closed`))
      }
    }

    const cdp: Cdp = {
      send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string, ms = timeout): Promise<T> {
        if (closed) return Promise.reject(new Error(`${method}: the browser connection closed`))
        const id = ++nextId
        return new Promise<T>((res, rej) => {
          const timer = clock.setTimeout(() => {
            waiting.delete(id)
            rej(new Error(`${method}: no answer`))
          }, ms)
          waiting.set(id, { method, sessionId, resolve: res as (v: unknown) => void, reject: rej, timer })
          try {
            ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
          } catch {
            clock.clearTimeout(timer)
            waiting.delete(id)
            rej(new Error(`${method}: could not be sent`))
          }
        })
      },
      on: (fn) => void listeners.push(fn),
      onClose: (fn) => void closers.push(fn),
      close() {
        end(false)
        ws.close()
      },
    }

    ws.onopen = () => {
      open = true
      clock.clearTimeout(openTimer)
      resolve(cdp)
    }
    ws.onmessage = (ev) => {
      let m: {
        id?: number
        method?: string
        params?: Record<string, unknown>
        sessionId?: string
        result?: unknown
        error?: unknown
      }
      try {
        m = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (typeof m.id === 'number') {
        const w = waiting.get(m.id)
        if (!w) return
        waiting.delete(m.id)
        clock.clearTimeout(w.timer)
        if (m.error) w.reject(new Error(`${w.method}: refused by the browser`))
        else w.resolve(m.result ?? {})
        return
      }
      if (closed || typeof m.method !== 'string') return
      // Chrome answers nothing more on a session whose tab has gone: whatever waits for it is told now, not at its time limit
      if (m.method === 'Target.detachedFromTarget') drop(m.params?.sessionId)
      const event: CdpEvent = {
        method: m.method,
        params: m.params ?? {},
        ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      }
      for (const fn of listeners) fn(event)
    }
    ws.onerror = () => {
      // 'close' follows
    }
    ws.onclose = () => {
      clock.clearTimeout(openTimer)
      if (!open) return reject(new Error('the browser could not be reached'))
      end(true)
    }
  })
}
