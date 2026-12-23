// Keeps a tool call that has ended from being sent afterwards (#2412). The MCP SDK may send one call several times: after a
// 401 or 403 once the sign-in was refreshed, and after a same-origin 307/308. Before each of these it can wait for longer
// than the call has left, and it does not look whether the call timed out meanwhile. By then its card is closed, and the
// owner may have approved it again.

import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

type FetchFn = (url: string | URL, init?: RequestInit) => Promise<Response>
type Call = { abort: AbortController }

const callIdOf = (m: unknown): unknown => {
  const r = m as { method?: unknown; id?: unknown } | null
  return r?.method === 'tools/call' ? r.id : undefined
}

function sentCallId(body: unknown): unknown {
  if (typeof body !== 'string') return undefined
  try {
    return callIdOf(JSON.parse(body))
  } catch {
    return undefined // a form of the sign-in flow
  }
}

/**
 * Judged per call, not per connection, so another call on the same connection goes on undisturbed. A call is live from the
 * moment the SDK hands it to the transport until it is cancelled (the SDK does that at its time limit) or answered; when the
 * connection closes, the SDK itself aborts what it still sends. A tool call that is not live never leaves, and one whose
 * request is still under way is aborted: a connection that is slow to open would otherwise carry it later.
 */
export class LateCallGuard {
  private readonly live = new Map<number, Call>()
  /** The SDK passes the same message object to `send` again for its own retries; those must not make a call live again. */
  private readonly seen = new WeakSet<object>()

  /** The transport's fetch: `base`, except for a tool call that is no longer live. */
  wrap(base: FetchFn): FetchFn {
    return async (url, init) => {
      const id = sentCallId(init?.body)
      if (id === undefined) return base(url, init)
      const call = this.live.get(Number(id))
      if (!call) return notSent()
      const signal = init?.signal ? AbortSignal.any([init.signal, call.abort.signal]) : call.abort.signal
      try {
        return await base(url, { ...init, signal })
      } catch (e) {
        if (call.abort.signal.aborted) return notSent()
        throw e
      }
    }
  }

  /** Call before the client connects: the client keeps a message handler that is already there and runs it first. */
  attach(transport: Transport): void {
    const send = transport.send.bind(transport)
    transport.send = async (message, options) => {
      const m = message as { method?: unknown; params?: { requestId?: unknown } }
      if (m.method === 'notifications/cancelled') this.end(m.params?.requestId)
      const id = callIdOf(message)
      if (id === undefined || this.seen.has(message)) return send(message, options)
      this.seen.add(message)
      const call: Call = { abort: new AbortController() }
      this.live.set(Number(id), call)
      try {
        await send(message, options)
      } finally {
        this.live.delete(Number(id)) // the SDK is done sending it, retries included
      }
    }
    transport.onmessage = (message) => {
      // The SDK reads the id of an answer as a number too, so "3" ends call 3.
      if (!('method' in message)) this.end(message.id)
    }
  }

  private end(id: unknown): void {
    const call = this.live.get(Number(id))
    if (!call) return
    this.live.delete(Number(id))
    call.abort.abort()
  }
}

/**
 * What the SDK gets for a call that was not sent. Nobody waits for the call, so this only ends the SDK's own send. It is
 * not an error, because the SDK would keep its "just signed in" mark and refuse to refresh at the next 401.
 */
const notSent = () => new Response(null, { status: 202 })
