// The two signed reads that sign in to an MCP server (protocol mcp-signin.ts), answered for SDK Main. The owner's device signed the frame
// (inbound.ts verified it before this runs); this file never sees an unsigned one. Main's own session owns the query that can start a
// sign-in, so the line goes to its host as one request file (session/sdk-main-command.ts, a file no session can read), exactly as a typed
// `/mcp` does, and what comes back is a short answer. The page address is in the reply to the signed start and nowhere else: not in a
// chat row, a log line, an error text or the card. The card itself ("Sign in to <server>") is raised by mcp-signin-cards.ts.
import { type Frame, MCP_SERVER_NAME_MAX } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { readAnswerFrame } from './frames-out.ts'
import { MCP_SIGN_IN, pastedCallback, signInPageUrl } from './sdk-thread/mcp-signin.ts'
import { askMainCommand, MAIN_SIGNIN_WAIT_MS } from './session/sdk-main-command.ts'

type Of<T extends Frame['type']> = Extract<Frame, { type: T }>

const WORDS = {
  noMain: "Main isn't running on this computer's own session, so there is nothing to sign in to.",
  badName: 'That server name cannot be used here.',
  noPage: 'The sign-in started, but the server gave no page to open. Try again.',
}

/**
 * A name Claude Code can have (`docs`, `plugin:x:y`, `claude.ai Canva`) that the typed line brings over unchanged: single plain spaces between
 * words only, no line break, control or invisible character, and no address in it (the line's last word can be the pasted one).
 */
export const mcpNameOk = (s: string) =>
  s.length > 0 && s.length <= MCP_SERVER_NAME_MAX && !/[^\S ]|[\p{Cc}\p{Cf}]|^ | $| {2}|:\/\//u.test(s)

export async function answerMcpSignIn(
  ctx: BridgeContext,
  f: Of<'mcp_sign_in_start'> | Of<'mcp_sign_in_complete'>,
): Promise<Frame> {
  const now = ctx.clock.now()
  const started = f.type === 'mcp_sign_in_start'
  const reply = (r: { ok: boolean; why?: string; status?: string; url?: string }): Frame =>
    started
      ? readAnswerFrame(now, 'mcp_sign_in_started', f.request_id, {
          server: f.server,
          ok: r.ok,
          ...(r.why ? { why: r.why } : {}),
          ...(r.url ? { url: r.url } : {}),
        })
      : readAnswerFrame(now, 'mcp_sign_in_completed', f.request_id, {
          server: f.server,
          status: r.status ?? '',
          ok: r.ok,
          ...(r.why ? { why: r.why } : {}),
        })
  if (!mcpNameOk(f.server)) return reply({ ok: false, why: WORDS.badName })
  if (!ctx.env?.mainSdk) return reply({ ok: false, why: WORDS.noMain })
  if (started) {
    // the host reads the server's status itself, first: a connected server is answered "already signed in", never a second sign-in
    const a = await askMainCommand(ctx, `/mcp ${MCP_SIGN_IN.startVerb} ${f.server}`, { waitMs: MAIN_SIGNIN_WAIT_MS })
    if (!a.ok) return reply({ ok: false, why: a.text })
    if (a.status === 'connected') return reply({ ok: true, why: a.text, status: a.status })
    const url = signInPageUrl(a.url)
    return url === null ? reply({ ok: false, why: WORDS.noPage }) : reply({ ok: true, url })
  }
  let line = `/mcp ${MCP_SIGN_IN.completeVerb} ${f.server}`
  if (f.pasted !== undefined && f.pasted.trim() !== '') {
    // refused here too, so a bad address never reaches the request file; the host checks it against the sign-in it started
    const p = pastedCallback(f.pasted)
    if (!p.ok) return reply({ ok: false, why: p.why })
    line = `${line} ${p.url}`
  }
  const a = await askMainCommand(ctx, line, { waitMs: MAIN_SIGNIN_WAIT_MS })
  return reply({ ok: a.ok, why: a.ok ? undefined : a.text, status: a.status })
}
