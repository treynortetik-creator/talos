// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, commit 9abb7287 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// Signing in to an MCP server that needs it, from a phone. The mechanism is T3's: ask the session's query to start the sign-in (it gives a
// page address and opens no browser), let the owner finish on that page, then either find the server already connected (a browser on this
// computer finished it) or hand the session the address the browser ended on, and reconnect. The paste check (origin and path of the
// sign-in's own redirect, one state, one code or one error, no fragment) follows T3's packages/shared/src/oauthCallback.ts (commit 9abb7287,
// MIT). The words, the other checks and the card are Talos's own.
//
// Everything here is the owner's: the only callers are the bridge's request for Main's host (session/sdk-main-command.ts, which it makes
// for the owner's signed frame) and a typed `/mcp` line (slash.ts, which refuses any other origin). The agent's own tools never reach it.
// Neither the pasted address nor the sign-in page address is ever written to a log, an audit line or an error text: both carry a code or a
// state.
import { MCP_PASTED_TOO_LONG, MCP_PASTED_WIRE_MAX } from '@talos-app/protocol'
import type { SdkMcpInfo } from './slash.ts'

/** The one place the two operations are named. `/mcp <verb> ...` and the wire names the Tools tab uses both read these. */
export const MCP_SIGN_IN = {
  startVerb: 'signin',
  completeVerb: 'signin-done',
  startWire: 'mcp_sign_in_start',
  completeWire: 'mcp_sign_in_complete',
} as const

/**
 * The longest pasted address taken: the wire's own limit. The address reaches the host in the request file (session/sdk-main-command.ts,
 * up to 16 KB), not in a typed line, so the typed line's length cap does not bind it (a typed `/mcp signin-done` is refused anyway,
 * typed-command.ts). Microsoft Entra codes alone run to ~1,000 characters.
 */
export const MCP_PASTE_MAX = MCP_PASTED_WIRE_MAX
/** The longest sign-in page address taken. */
export const MCP_AUTH_URL_MAX = 2000
const NAME_LOG_MAX = 80
/**
 * How long the host spends on one SDK call of a sign-in, and how many a complete can make (status, hand over, reconnect, status).
 * Four calls of 8 s are 32 s: inside the bridge's 40 s wait (session/sdk-main-command.ts) and the app's 45 s (protocol).
 */
export const MCP_SIGN_IN_CALL_MS = 8_000
export const MCP_SIGN_IN_CALLS = 4
/** How long a started sign-in's redirect is remembered for the paste check: no longer than the CLI's own pending flow. */
export const MCP_SIGN_IN_FLOW_MS = 10 * 60_000

export const MCP_SIGN_IN_WORDS = {
  noServer: (name: string) => `The session has no MCP server called ${name}.`,
  notNeeded: (name: string) => `${name} does not need a sign-in.`,
  alreadyIn: (name: string) => `${name} is already signed in.`,
  startFailed: (name: string) => `Couldn't start the sign-in to ${name}. Try again.`,
  secretNotGiven: (name: string) =>
    `Couldn't give Claude the client secret for ${name}, so the sign-in was not started. Try again.`,
  secretNotCleared: (name: string) =>
    `Couldn't clear the client secret Claude had for ${name} before, so the sign-in was not started. Try again.`,
  cardRaised: (name: string) => `A card to sign in to ${name} is in this thread.`,
  cardOpen: (name: string) => `The card to sign in to ${name} is already in this thread.`,
  badUrl: 'That is not an address. Paste the whole address from your browser.',
  tooLong: MCP_PASTED_TOO_LONG,
  noFlow: 'That sign-in was not started here, or it has run out of time. Start it again from the card.',
  wrongPage:
    'That address is not where this sign-in sends the browser back to. Paste the one your browser ended on after you approved.',
  foreignHost: 'That address does not go to this computer. Paste the one your browser ended on after you approved.',
  noCode: 'That address has no sign-in code in it. Paste the one your browser ended on after you approved.',
  notAccepted:
    'Claude did not take that address. Paste the address your browser ended on after you approved, or start again.',
  noReconnect: (name: string) => `Signed in, but ${name} did not reconnect. Restart the session to use it.`,
  done: (name: string) => `Signed in to ${name}.`,
  notDone: (name: string, status: string) => `${name} is not connected yet (${status}).`,
  ownerOnly: 'Only you can sign in to a server, from the app.',
  usage: (verb: string) => `Say which server: /mcp ${verb} <name>.`,
  needsAuthMark: 'sign in needed',
  cantAsk: "This session can't sign in to servers.",
}

/** The part of a session's query these two operations use (the SDK has the calls at run time; its type files do not list the sign-in ones). */
export interface McpSignInQuery {
  mcpServerStatus(): Promise<SdkMcpInfo[]>
  mcpAuthenticate(serverName: string): Promise<unknown>
  mcpSubmitOAuthCallbackUrl(serverName: string, callbackUrl: string): Promise<unknown>
  reconnectMcpServer(serverName: string): Promise<void>
}

/** What a started sign-in's page said about where it ends: the redirect's origin and path, and its state. Kept in memory by the host only. */
export type McpSignInFlow = { origin: string; path: string; state?: string; at: number }

export type McpSignInDeps = {
  q: McpSignInQuery
  /** The started flows of this run, by server (the host's own map). Absent: the paste is checked for its shape only. */
  flows?: Map<string, McpSignInFlow>
  now?: () => number
  /** Bounds one SDK call (the runner's own bound). */
  within: <T>(p: Promise<T>, ms?: number) => Promise<T>
  /** Only an event name and the server's name: never an address. */
  audit?: (event: string, fields?: Record<string, string>) => void
  /** Gives Claude the client secret the owner typed for this server, or clears one left from before, or says why it could not. Absent: nothing to give. */
  giveSecret?: (serverName: string) => Promise<{ ok: true } | { ok: false; why: string }>
}

export type McpSignInResult = { ok: boolean; text: string; url?: string; status?: string }

const note = (d: McpSignInDeps, event: string, name: string, extra: Record<string, string> = {}) =>
  d.audit?.(event, { server: name.slice(0, NAME_LOG_MAX), ...extra })

let signedInAt = 0
/** When a sign-in last went through in this process: a server that hung a thread's start is then tried again (mcp-stall.ts). */
export const lastSignInAt = (): number => signedInAt
const signedIn = (d: McpSignInDeps): void => {
  signedInAt = d.now?.() ?? Date.now()
}

/** True for a status that asks for a sign-in. */
export const needsSignIn = (m: { status: string }): boolean => m.status === 'needs-auth'

/** A sign-in page address a button may open: http(s), within the cap. Anything else is null. */
export function signInPageUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > MCP_AUTH_URL_MAX) return null
  try {
    const u = new URL(v)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null
  } catch {
    return null
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The address the owner pasted, as one this computer's sign-in callback can be: a URL (a browser's bar can hide its `http://`), on this
 * computer's own address, with no login in it and no fragment, carrying exactly one state and exactly one code or one error. With `flow`
 * (the redirect the started sign-in named) it must also be that redirect's origin and path with that state. `flow: null` is a sign-in
 * that was not started here or ran out of time. The length limit holds for the address as pasted and as normalized. The reason never
 * quotes the address.
 */
export function pastedCallback(
  value: unknown,
  flow?: McpSignInFlow | null,
): { ok: true; url: string } | { ok: false; why: string } {
  if (typeof value !== 'string') return { ok: false, why: MCP_SIGN_IN_WORDS.badUrl }
  const pasted = value.trim()
  if (pasted.length > MCP_PASTE_MAX) return { ok: false, why: MCP_SIGN_IN_WORDS.tooLong }
  if (pasted === '' || /\s/.test(pasted)) return { ok: false, why: MCP_SIGN_IN_WORDS.badUrl }
  if (flow === null) return { ok: false, why: MCP_SIGN_IN_WORDS.noFlow }
  let u: URL
  try {
    u = new URL(
      /^[a-z][a-z\d+.-]*:\/\//iu.test(pasted) ? pasted : `${flow ? new URL(flow.origin).protocol : 'http:'}//${pasted}`,
    )
  } catch {
    return { ok: false, why: MCP_SIGN_IN_WORDS.badUrl }
  }
  // the address handed on is this one: an added `http://` or an escaped character can take it over the limit
  if (u.toString().length > MCP_PASTE_MAX) return { ok: false, why: MCP_SIGN_IN_WORDS.tooLong }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, why: MCP_SIGN_IN_WORDS.badUrl }
  if (!LOCAL_HOSTS.has(u.hostname)) return { ok: false, why: MCP_SIGN_IN_WORDS.foreignHost }
  if (u.username !== '' || u.password !== '') return { ok: false, why: MCP_SIGN_IN_WORDS.foreignHost }
  const codes = u.searchParams.getAll('code')
  const errors = u.searchParams.getAll('error')
  const states = u.searchParams.getAll('state')
  const oneCode = codes.length === 1 && codes[0] !== '' && errors.length === 0
  const oneError = errors.length === 1 && errors[0] !== '' && codes.length === 0
  if (!oneCode && !oneError) return { ok: false, why: MCP_SIGN_IN_WORDS.noCode }
  if (u.hash !== '' || states.length !== 1) return { ok: false, why: MCP_SIGN_IN_WORDS.wrongPage }
  if (
    flow &&
    (u.origin !== flow.origin || u.pathname !== flow.path || (flow.state !== undefined && states[0] !== flow.state))
  )
    return { ok: false, why: MCP_SIGN_IN_WORDS.wrongPage }
  return { ok: true, url: u.toString() }
}

/** Where a sign-in page sends the browser back to (its `redirect_uri`) and its state, or undefined when it names no usable redirect. */
function flowOf(authUrl: string, at: number): McpSignInFlow | undefined {
  try {
    const page = new URL(authUrl)
    const redirect = page.searchParams.get('redirect_uri')
    if (!redirect) return undefined
    const r = new URL(redirect)
    if ((r.protocol !== 'http:' && r.protocol !== 'https:') || !LOCAL_HOSTS.has(r.hostname)) return undefined
    const state = page.searchParams.get('state')
    return { origin: r.origin, path: r.pathname, ...(state ? { state } : {}), at }
  } catch {
    return undefined
  }
}

/** Starts the sign-in of one server of this session: its page address, or why not. A name the session does not list is refused first. */
export async function mcpSignInStart(d: McpSignInDeps, name: string): Promise<McpSignInResult> {
  let status: string | undefined
  try {
    status = (await d.within(d.q.mcpServerStatus())).find((m) => m.name === name)?.status
  } catch {
    note(d, 'mcp_signin_failed', name, { step: 'status' })
    return { ok: false, text: MCP_SIGN_IN_WORDS.startFailed(name) }
  }
  if (status === undefined) return { ok: false, text: MCP_SIGN_IN_WORDS.noServer(name) }
  if (status === 'connected') return { ok: true, text: MCP_SIGN_IN_WORDS.alreadyIn(name), status }
  if (d.giveSecret) {
    // without its secret the sign-in would only fail at the end, with nothing saying why: it is not started
    const given = await d.within(d.giveSecret(name)).catch(() => null)
    if (!given?.ok) {
      note(d, 'mcp_signin_failed', name, { step: 'secret' })
      return { ok: false, text: given?.why ?? MCP_SIGN_IN_WORDS.secretNotGiven(name), status }
    }
  }
  try {
    const reply = (await d.within(d.q.mcpAuthenticate(name))) as {
      requiresUserAction?: unknown
      authUrl?: unknown
    } | null
    const url = reply?.requiresUserAction === true ? signInPageUrl(reply.authUrl) : null
    if (url === null) return { ok: false, text: MCP_SIGN_IN_WORDS.notNeeded(name) }
    const flow = flowOf(url, d.now?.() ?? Date.now())
    if (flow) d.flows?.set(name, flow)
    else d.flows?.delete(name) // a page with no usable redirect: a paste cannot be tied to it
    note(d, 'mcp_signin_started', name)
    return { ok: true, text: MCP_SIGN_IN_WORDS.cardRaised(name), url, status }
  } catch {
    // the error text of a failed call can quote the address: it is dropped
    note(d, 'mcp_signin_failed', name, { step: 'start' })
    return { ok: false, text: MCP_SIGN_IN_WORDS.startFailed(name) }
  }
}

/**
 * Finishes one server's sign-in. Already connected: done, and the SDK is asked nothing more. Otherwise the pasted address must pass
 * `pastedCallback` before the SDK sees it; it is handed over, the server is reconnected, and the new status is the answer.
 */
export async function mcpSignInComplete(d: McpSignInDeps, name: string, pasted: unknown): Promise<McpSignInResult> {
  let status: string | undefined
  try {
    status = (await d.within(d.q.mcpServerStatus())).find((m) => m.name === name)?.status
  } catch {
    note(d, 'mcp_signin_failed', name, { step: 'status' })
    return { ok: false, text: MCP_SIGN_IN_WORDS.startFailed(name) }
  }
  if (status === undefined) return { ok: false, text: MCP_SIGN_IN_WORDS.noServer(name) }
  if (status === 'connected') {
    d.flows?.delete(name)
    signedIn(d)
    return { ok: true, text: MCP_SIGN_IN_WORDS.done(name), status }
  }
  let flow: McpSignInFlow | null | undefined
  if (d.flows) {
    const had = d.flows.get(name)
    flow = had && (d.now?.() ?? Date.now()) - had.at <= MCP_SIGN_IN_FLOW_MS ? had : null
    if (had && flow === null) d.flows.delete(name)
  }
  const cb = pastedCallback(pasted, flow)
  if (!cb.ok) {
    note(d, 'mcp_signin_refused', name)
    return { ok: false, text: cb.why, status }
  }
  try {
    await d.within(d.q.mcpSubmitOAuthCallbackUrl(name, cb.url))
  } catch {
    note(d, 'mcp_signin_failed', name, { step: 'submit' })
    return { ok: false, text: MCP_SIGN_IN_WORDS.notAccepted, status }
  }
  try {
    await d.within(d.q.reconnectMcpServer(name))
  } catch {
    note(d, 'mcp_signin_failed', name, { step: 'reconnect' })
    return { ok: false, text: MCP_SIGN_IN_WORDS.noReconnect(name), status }
  }
  let after = status
  try {
    after = (await d.within(d.q.mcpServerStatus())).find((m) => m.name === name)?.status ?? status
  } catch {
    // the sign-in went in; the status could not be read again
  }
  d.flows?.delete(name)
  note(d, 'mcp_signin_done', name, { status: after })
  if (after === 'connected') signedIn(d)
  return after === 'connected'
    ? { ok: true, text: MCP_SIGN_IN_WORDS.done(name), status: after }
    : { ok: false, text: MCP_SIGN_IN_WORDS.notDone(name, after), status: after }
}
