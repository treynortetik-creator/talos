// Ported from t3code packages/effect-codex-app-server/src/protocol.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The talk with an agent's program (`codex app-server`, `agy acp`): one JSON message per line on its stdin and stdout, requests in both directions. Kept from T3, with
// plain promises in place of Effect: the bound on one line, the tolerance for a few lines that are no messages, every open request
// failing when the program ends, and an answer to every request of the program (a handler that throws is a no, never a silence).
// Left out: the logging hooks, the typed schema and the cap on open handlers (one thread asks for little at a time).
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

const MAX_INCOMING_MESSAGE_BYTES = 128 * 1024 * 1024
const MAX_CONSECUTIVE_STRAY_LINES = 100

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const isId = (v: unknown): v is string | number => typeof v === 'string' || typeof v === 'number'

/** The program's own error to a request. */
export class WireError extends Error {
  constructor(
    message: string,
    readonly code: unknown,
    /** What the program says beside it. */
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export type Wire = {
  /** Rejects with the program's own error, or with why the talk ended. */
  request(method: string, params?: unknown): Promise<unknown>
  notify(method: string, params?: unknown): void
  /** No more is read or sent; open requests fail. */
  close(): void
}

export function lineWire(o: {
  stdin: Writable
  stdout: Readable
  onNotification: (method: string, params: unknown) => void
  /** The answer to a request of the program; `id` is how the program names it. A throw is sent as an error. */
  onRequest: (method: string, params: unknown, id: string | number) => unknown
  /** The talk ended without `close`: once. */
  onEnd: (why: Error) => void
  maxLineBytes?: number
  /** Each message says `jsonrpc: "2.0"` (ACP); Codex leaves it out. */
  jsonrpc?: true
}): Wire {
  const max = o.maxLineBytes ?? MAX_INCOMING_MESSAGE_BYTES
  const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void }>()
  const decoder = new StringDecoder('utf8')
  let nextId = 1
  let parts: string[] = []
  let bytes = 0
  let stray = 0
  let ended: Error | null = null

  const end = (why: Error, tell = true): void => {
    if (ended) return
    ended = why
    parts = []
    for (const p of pending.values()) p.reject(why)
    pending.clear()
    if (tell) o.onEnd(why)
  }
  const send = (message: Json): void => {
    if (!ended) o.stdin.write(`${JSON.stringify(o.jsonrpc ? { jsonrpc: '2.0', ...message } : message)}\n`)
  }

  const answer = async (id: string | number, method: string, params: unknown): Promise<void> => {
    try {
      const result = await o.onRequest(method, params, id)
      send({ id, result: result ?? null })
    } catch {
      send({ id, error: { code: -32601, message: 'Not allowed here.' } })
    }
  }

  const route = (line: string): void => {
    if (line.trim() === '') return
    let m: unknown
    try {
      m = JSON.parse(line)
    } catch {
      m = null
    }
    if (isObject(m) && typeof m.method === 'string') {
      stray = 0
      if (isId(m.id)) void answer(m.id, m.method, m.params)
      else o.onNotification(m.method, m.params)
    } else if (isObject(m) && isId(m.id)) {
      stray = 0
      const p = pending.get(String(m.id))
      pending.delete(String(m.id))
      if (isObject(m.error))
        p?.reject(new WireError(String(m.error.message ?? 'the request failed'), m.error.code, m.error.data))
      else p?.resolve(m.result)
    } else if (++stray > MAX_CONSECUTIVE_STRAY_LINES) end(new Error('the agent’s program sent no readable messages'))
  }

  o.stdout.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    for (let start = 0; start < text.length && !ended; ) {
      const newline = text.indexOf('\n', start)
      const part = text.slice(start, newline < 0 ? text.length : newline)
      bytes += Buffer.byteLength(part)
      if (bytes > max) return end(new Error('the agent’s program sent a message that is too long'))
      parts.push(part)
      if (newline < 0) return
      const line = parts.join('')
      parts = []
      bytes = 0
      route(line)
      start = newline + 1
    }
  })
  const gone = () => end(new Error('the agent’s program ended'))
  for (const e of ['end', 'close', 'error']) o.stdout.on(e, gone)
  o.stdin.on('error', gone)

  return {
    request(method, params) {
      if (ended) return Promise.reject(ended)
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(String(id), { resolve, reject })
        send({ id, method, ...(params === undefined ? {} : { params }) })
      })
    },
    notify: (method, params) => send({ method, ...(params === undefined ? {} : { params }) }),
    close: () => end(new Error('closed'), false),
  }
}
