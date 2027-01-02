import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { Ulid } from './ids.ts'

// Signing in to an MCP server that asks for it, from the app. Two signed reads, each answered to the asking socket only and never stored
// (frame-table.ts, family v2_read), so a replay never starts a second sign-in.
//
//   mcp_sign_in_start { server }              -> mcp_sign_in_started { server, ok, why?, url? }
//   mcp_sign_in_complete { server, pasted? }  -> mcp_sign_in_completed { server, status, ok, why? }
//
// Only the owner's signed device can send either. The bridge puts a card ("Sign in to <server>", with the server's own host) into the main
// thread when a server needs one; the card holds no login address. Its button sends `mcp_sign_in_start`, and the page address (`url`)
// comes back ONLY in that answer, to the asking socket; the app opens it and shows the box for the address the browser ended on.
// `pasted` is an address with a login code in it: the bridge refuses anything that does not go to this computer, and neither side
// logs it. `request_id` is the read's own routing key (every signed read has one).
export const MCP_SIGN_IN_FEATURE = 'mcp-signin/1'
/** The most a server name may be on the wire. The bridge keeps this length and also refuses a name its typed line could not carry (mcpNameOk). */
export const MCP_SERVER_NAME_MAX = 120
/**
 * The most a pasted address may be, on the wire and in the bridge alike (the bridge also holds the address to it once `http://` is added
 * and characters are escaped). The app refuses a longer one before it is sent, because the relay refuses the whole frame.
 */
export const MCP_PASTED_WIRE_MAX = 2000
/** What the owner reads when an address is over that limit, whichever side refuses it. */
export const MCP_PASTED_TOO_LONG =
  'That address is too long to be the right one. Paste the one your browser ended on after you approved.'
/**
 * A sign-in's host answer takes up to four SDK calls of 8 s each (32 s), and the bridge waits 40 s for it (apps/bridge mcp-signin.ts);
 * the app waits a little longer than that.
 */
export const MCP_SIGN_IN_ANSWER_MS = 45_000

const Server = z.string().min(1).max(MCP_SERVER_NAME_MAX)

export const McpSignInStartFrame = ownerFrame('mcp_sign_in_start', { request_id: Ulid, server: Server })
export const McpSignInStartedFrame = frame('mcp_sign_in_started', {
  request_id: Ulid,
  server: Server,
  ok: z.boolean(),
  /** Plain words for the owner when `ok` is false. Never an address. */
  why: z.string().max(400).optional(),
  /** The server's sign-in page (http or https). Only here, only to the signed start's asker; the app opens it in a new tab. */
  url: z
    .string()
    .max(2000)
    .refine((u) => /^https?:\/\//i.test(u), 'not an http(s) address')
    .optional(),
})
export const McpSignInCompleteFrame = ownerFrame('mcp_sign_in_complete', {
  request_id: Ulid,
  server: Server,
  pasted: z.string().max(MCP_PASTED_WIRE_MAX).optional(),
})
export const McpSignInCompletedFrame = frame('mcp_sign_in_completed', {
  request_id: Ulid,
  server: Server,
  /** The server's status after the attempt (`connected`, `needs-auth`, `failed`, ...), or empty when it could not be read. */
  status: z.string().max(40),
  ok: z.boolean(),
  why: z.string().max(400).optional(),
})
