// What one running tool call carries with it, for the code far below it (the MCP server sets it up around each `tools/call`):
//  - a way to speak to the caller mid-call: when the call carried a `progressToken`, a note goes out as `notifications/progress`
//    with a `message`. Claude Code shows that line in its tool-use display; it does not put it in the model's context, so a hold is
//    also said in the final result (runCall appends it). With no token (or outside a call) a note is dropped.
//  - the call's cancel signal (the client gave up, or its tool timeout passed): a send that is still waiting stops and sends nothing.
//  - how long the call has spent waiting for Main so far, ONE budget for every step of the call (file, page, text).
//  - a way to act once the call's result was written to the caller (only `read_inbound` results are followed).
//  - which session of SDK Main calls, as the supervisor's proxy names it (supervisor/main-bridge.ts).
//  - that the supervisor itself reads, to start Main's turn with what waits (supervisor/main-first-request.ts).
import { AsyncLocalStorage } from 'node:async_hooks'

type Notify = (text: string, step: number) => Promise<void>
type WhenWritten = (run: () => void) => void
type CallState = {
  notify: Notify | undefined
  step: number
  signal: AbortSignal | undefined
  heldMs: number
  mainSession: string | undefined
  whenWritten: WhenWritten | undefined
  firstRequest: string | undefined
}

/** The `_meta` key of a tool call that names the SDK Main session: new at every start of Main, the same while its bridge restarts. */
export const MAIN_SESSION_META = 'talos/main-session'
/** The `_meta` key of the supervisor's own `read_inbound`: the uuid of the turn it wants to start with the result. Never let through from Main. */
export const FIRST_REQUEST_META = 'talos/first-request'
/** The supervisor's word to the bridge it hosts that a turn of SDK Main began or ended. It carries nothing: the bridge reads the live file. */
export const MAIN_CHANGED_METHOD = 'notifications/talos/main_changed'

const store = new AsyncLocalStorage<CallState>()

/** The words appended to a finished call that waited for Main. True whatever the call's outcome was. */
export const heldNote = (heldMs: number) =>
  `Talos's main session was not answering; this call waited ${Math.max(1, Math.round(heldMs / 1000))} s for it before it went through.`

/** Runs one tool call with its way to speak, its cancel signal and a fresh wait budget. A call that waited says so in its result. */
export async function runCall<R extends { isError?: boolean; content?: unknown }>(
  o: {
    notify?: Notify
    signal?: AbortSignal
    mainSession?: unknown
    whenWritten?: WhenWritten
    firstRequest?: unknown
  },
  run: () => Promise<R>,
): Promise<R> {
  const mainSession = typeof o.mainSession === 'string' ? o.mainSession : undefined
  const { notify, signal, whenWritten } = o
  const firstRequest = typeof o.firstRequest === 'string' ? o.firstRequest : undefined
  const c: CallState = { notify, step: 0, signal, heldMs: 0, mainSession, whenWritten, firstRequest }
  const r = await store.run(c, run)
  if (c.heldMs <= 0 || r.isError || !Array.isArray(r.content)) return r
  return { ...r, content: [...r.content, { type: 'text', text: heldNote(c.heldMs) }] }
}

/** The MCP server's `notify` for a call's progressToken, or none without one. */
export function progressNotify(
  token: string | number | undefined,
  send: (n: { method: 'notifications/progress'; params: Record<string, unknown> }) => Promise<void>,
): Notify | undefined {
  if (token === undefined) return undefined
  return (message, progress) =>
    send({ method: 'notifications/progress', params: { progressToken: token, progress, message } })
}

/** Says `text` to the caller of the running tool call, if it can be reached. Never throws, never waits. */
export function callNote(text: string): void {
  const c = store.getStore()
  if (!c?.notify) return
  c.step += 1
  c.notify(text, c.step).catch(() => {})
}

/**
 * Runs `run` outside the current call: a follow-up that outlives its call (a spoken copy of a reply) takes nothing of it, neither
 * its cancel signal, nor its used-up wait budget, nor its progress channel (which is dead once the call has answered).
 */
export const detachedCall = <T>(run: () => T): T => store.exit(run)

/** The running call's cancel signal, if it has one. */
export const callSignal = (): AbortSignal | undefined => store.getStore()?.signal

/** The SDK Main session that made the running call, when the call says. */
export const callMainSession = (): string | undefined => store.getStore()?.mainSession

/** The uuid of the turn the supervisor wants to start with this read, when it is the one reading. */
export const callFirstRequest = (): string | undefined => store.getStore()?.firstRequest

/** Runs `run` once the running call's result was written to the caller; never when it was not, or when nobody can tell. */
export const callWritten = (run: () => void): void => store.getStore()?.whenWritten?.(run)

/** How long the running call has already waited for Main (0 outside a call). */
export const callHeldMs = (): number => store.getStore()?.heldMs ?? 0

/** Adds to the running call's wait. */
export function addCallHeld(ms: number): void {
  const c = store.getStore()
  if (c) c.heldMs += ms
}
