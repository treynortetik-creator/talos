// The app's live connection over plain HTTPS, for a network that blocks WebSockets: the frames of /ws, posted and polled.
// http.ts spreads these routes into `routes`; kept here so http.ts stays under its size limit.
import { z } from 'zod'
import type { RouteDef } from './http.ts'

/** Names one HTTPS link (POST /api/link); useless without the session that opened it. */
const LinkId = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export const linkRouteDefs = {
  appLinkOpen: {
    id: 'appLinkOpen',
    method: 'POST',
    path: '/api/link',
    auth: 'session',
    owner: 'WP1',
    req: z.object({}),
    res: z.object({ id: LinkId }),
    note: 'spends the /ws rate limit; the first frame sent must be the hello, as on /ws',
  },
  appLinkSend: {
    id: 'appLinkSend',
    method: 'POST',
    path: '/api/link/send',
    auth: 'session',
    owner: 'WP1',
    req: z.object({
      id: LinkId,
      n: z.number().int().positive(),
      frames: z.array(z.string()).max(100),
      close: z.literal(true).optional(),
    }),
    note: 'one batch of frames, in order; batch `n` is taken once, a repeat answers 204 and does nothing; 404 unknown or not this session',
  },
  appLinkPoll: {
    id: 'appLinkPoll',
    method: 'POST',
    path: '/api/link/poll',
    auth: 'session',
    owner: 'WP1',
    req: z.object({ id: LinkId, n: z.number().int().positive() }),
    res: z.object({
      frames: z.array(z.string()),
      close: z.object({ code: z.number().int(), reason: z.string().optional() }).optional(),
    }),
    note: 'waits up to 20 s for frames; asking for answer `n` again repeats it; `close` carries the code /ws would close with',
  },
} as const satisfies Record<string, RouteDef>
