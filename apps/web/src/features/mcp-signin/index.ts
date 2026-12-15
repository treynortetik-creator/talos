// Signing in to an MCP server that asks for it (protocol mcp-signin.ts). `startMcpSignIn` is the one way a sign-in begins: it sends the
// signed start frame, and the reply carries the sign-in page address (the card holds none). A failure, of the start or of the finish, is
// told to whoever subscribes (the card shows it in plain words, a toast or a tab may too).
import { MCP_SIGN_IN_FEATURE } from '@talos-app/protocol'
import { boundMcpSignInClient } from '../../lib/mcpSignInBinding.ts'
import { MCP_SIGN_IN_UI } from './words.ts'

export type McpSignInNote = { server: string; ok: boolean; why: string }
const listeners = new Set<(n: McpSignInNote) => void>()

/** Hears a start or a finish that did not go through (and a start that did: ok, no words). Returns the way to stop hearing. */
export function onMcpSignInNote(fn: (n: McpSignInNote) => void): () => void {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}
const tell = (n: McpSignInNote) => {
  for (const fn of listeners) fn(n)
}

export type McpSignInStarted = { ok: boolean; why: string; url?: string }

/** Starts the sign-in of one server: resolves with the reply (its `url` is the page to open), and tells the notes. Never rejects. */
export async function startMcpSignIn(server: string): Promise<McpSignInStarted> {
  const client = boundMcpSignInClient()
  const fail = (why: string): McpSignInStarted => {
    tell({ server, ok: false, why })
    return { ok: false, why }
  }
  if (!client?.mcpSignIn) return fail(MCP_SIGN_IN_UI.offline)
  if (!client.store.getState().presence.features?.includes(MCP_SIGN_IN_FEATURE)) return fail(MCP_SIGN_IN_UI.old)
  try {
    const r = await client.mcpSignIn.start(server)
    const why = r.why ?? ''
    tell({ server, ok: r.ok, why })
    return { ok: r.ok, why, ...(r.url ? { url: r.url } : {}) }
  } catch {
    return fail(MCP_SIGN_IN_UI.failed)
  }
}

/** Finishes a sign-in with the address the browser ended on (or none, when it finished on this computer). Throws when the frame did not get an answer. */
export async function completeMcpSignIn(server: string, pasted?: string) {
  const client = boundMcpSignInClient()
  if (!client?.mcpSignIn) throw new Error(MCP_SIGN_IN_UI.offline)
  const r = await client.mcpSignIn.complete(server, pasted)
  if (!r.ok) tell({ server, ok: false, why: r.why ?? MCP_SIGN_IN_UI.notConnected(server, r.status) })
  return r
}
