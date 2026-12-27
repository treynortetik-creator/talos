// Settings, Other agents: signing in to an agent that is not Claude, and out again. A signed read like voice.local: only the owner's own
// device can send it, the relay passes it to the Mac and the answer back to the asking socket, and keeps, stores and logs nothing. The Mac
// does the work (bridge src/other-agents/signin.ts); the answer is a snapshot the app asks for again while something goes on. No sign-in token
// is ever in it. Split out of frames.ts, which re-exports the frames.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { Ulid } from './ids.ts'
import { ThreadAgentStrict } from './thread-agent.ts'

/** The pages an answer may name, by origin: the app opens no other, whatever the relay wrote into it. */
export const AGENT_SIGNIN_ORIGINS: readonly string[] = [
  'https://auth.openai.com',
  'https://accounts.google.com',
  'https://cursor.com', // where xAI's own program sends the person to sign in to Grok
]
/** The Mac has no such agent, or its owner has not switched it on there: the app then shows no card for one it keeps back. */
export const AGENT_UNKNOWN_HERE = 'This Talos does not know that agent.'

export const AgentSignInFrame = ownerFrame('agent.signin', {
  request_id: Ulid,
  /** The agent's word (thread-agent.ts). */
  agent: ThreadAgentStrict,
  /** `status` only looks. `start` fetches the agent's program when this Mac has none that fits, then starts the sign-in; it answers at once. */
  op: z.enum(['status', 'start', 'code', 'cancel', 'signout']),
  /** With `start`: the owner sits at this Mac, so the page opens in its own browser. Else there is a link and a code. */
  here: z.boolean().optional(),
  /** With `code`: what the agent's page gave the owner to bring back. Only the program on the Mac that made the page's link can use it. */
  code: z.string().min(1).max(2000).optional(),
})

/**
 * `phase`: out, in, ended (OpenAI refused the sign-in), missing (signed in, and the program is gone), fetching (`done_mb` of `fetch_mb`),
 * starting, browser (the page is open on the Mac), code (`url` and `code`), paste (`url`, whose page gives a code to bring back) or failed (`message` says why). An open string, so a newer Mac's
 * new value degrades one line, not the frame.
 */
export const AgentSignInResultFrame = frame('agent.signin_result', {
  request_id: Ulid,
  agent: ThreadAgentStrict,
  phase: z.string().min(1).max(20),
  /** What the Mac has to fetch first, in MB; absent: nothing. */
  fetch_mb: z.number().int().min(0).optional(),
  done_mb: z.number().int().min(0).optional(),
  url: z.string().max(2000).optional(),
  code: z.string().max(40).optional(),
  /** With a link or a code: the Mac's key and its signature (bridge-auth.ts `signAgentSignIn`), so nobody on the way can put in their own. */
  pubkey: z.string().max(100).optional(),
  sig: z.string().max(200).optional(),
  message: z.string().max(300).optional(),
})
