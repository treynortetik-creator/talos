// Signing in to Nyx for the Memory view, through the relay. Nyx sends the browser back to the relay's one registered address
// (GET /oauth/nyx), and the relay hands the result to the Mac that asked. Only the Mac keeps the PKCE verifier and, later, the
// tokens: the relay holds a short-lived row of who asked (`nyx.connect`) and forwards the code once (`nyx.callback`). Neither
// frame is ever stored or replayed, and neither may carry a verifier or a token.
import { z } from 'zod'
import { strictFrame } from './frame-base.ts'
import { parseNyxUrl } from './nyx.ts'

/** The Mac lists this when it can take a Nyx sign-in result; the relay takes `nyx.connect` only from a Mac that does. */
export const NYX_READ_FEATURE = 'nyx-read/1'
/** The Mac lists this when it can add Nyx to an agent (`nyx.read` ops agents, agent_add, agent_remove). */
export const NYX_AGENTS_FEATURE = 'nyx-agents/1'
/** How long the relay waits for the browser to come back from Nyx. */
export const NYX_PENDING_TTL_MS = 5 * 60_000
/** Sign-ins waiting at once, per relay (one relay serves one workspace). */
export const NYX_PENDING_MAX = 8
/** What a state looks like: 32 random bytes, base64url. The Mac makes it. */
export const NYX_STATE_RE = /^[A-Za-z0-9_-]{43}$/

const State = z.string().regex(NYX_STATE_RE)

/** The Mac registers a sign-in it is about to send the owner to. `consumer` says which grant it is for (the Memory view first). */
export const NyxConnectFrame = strictFrame('nyx.connect', {
  state: State,
  consumer: z.string().regex(/^[a-z0-9_-]{1,64}$/),
  client_id: z.string().min(1).max(200),
  // kept exactly as sent: the relay compares it, byte for byte, with the `iss` Nyx puts on the return address
  issuer: z.string().refine((v) => parseNyxUrl(v) !== null, 'an https address'),
})

/** The relay passes what Nyx put on the browser's return address, once, to the Mac that registered the state. */
export const NyxCallbackFrame = strictFrame('nyx.callback', {
  state: State,
  code: z.string().min(1).max(2000),
  iss: z.string().min(1).max(2000),
})
