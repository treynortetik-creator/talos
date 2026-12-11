// The Memory view's read of Nyx, app to Mac and back. The Mac holds the sign-in and calls Nyx; the phone asks one signed question
// and gets one answer. Like the other signed reads the relay passes both along and keeps neither: a snippet or a page body is
// never stored, replayed or logged on the way. Only the Mac's own `nyx-read/1` (frames-nyx.ts) says it answers.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { Ulid } from './ids.ts'

/** Most results one answer carries, and the longest snippet or page body kept (the Mac cuts to these; the frame cap is 256 KiB). */
export const NYX_RESULTS_MAX = 50
export const NYX_SNIPPET_MAX = 1000
export const NYX_BODY_MAX = 60_000

/** One signed ask. `q` goes with `search`, `page_id` (a Nyx page id) with `open`; the Mac checks they are there. */
export const NyxReadFrame = ownerFrame('nyx.read', {
  request_id: Ulid,
  op: z.enum(['status', 'signin', 'search', 'open', 'signout', 'agents', 'agent_add', 'agent_remove']),
  q: z.string().min(1).max(500).optional(),
  page_id: z.string().min(1).max(64).optional(),
  /** With `agent_add` and `agent_remove`: `main` or a thread id. `nyx_url` is the address the owner saw; the Mac refuses a different one. */
  agent: z.string().min(1).max(64).optional(),
  nyx_url: z.string().min(1).max(2000).optional(),
})

/**
 * One agent's row in Nyx > Add Nyx to agents. `state` is off, pending (asked, waiting for sign-in or a restart), on (the session
 * showed the Nyx tools connected), failed (`why` says), unavailable or uses_main (a thread that shares Main's session); a value
 * this app does not know reads as unavailable. `tools` are the Nyx tool names the session showed.
 */
export const NyxAgentRow = z.object({
  id: z.string().min(1).max(64),
  state: z.string().min(1).max(20),
  tools: z.array(z.string().max(80)).max(20).optional(),
  why: z.string().max(300).optional(),
})
export type NyxAgentRowT = z.infer<typeof NyxAgentRow>

const Ref = {
  id: z.string().min(1).max(64),
  title: z.string().max(300),
  /** Whose page it is in Nyx: the owner's own, a team's (named in `team_name`) or the company's. */
  scope: z.enum(['mine', 'team', 'company']),
  team_name: z.string().max(200).nullable(),
  /** The canonical page address at Nyx. */
  citation: z.string().min(1).max(2000),
}

/**
 * `ok`: results or a page. `signed_in` / `signed_out`: the answer to `status`, `signin` (with `url` to open) and `signout`.
 * `expired`: Nyx refused the grant and a new sign-in is needed. `timeout`: Nyx did not answer in time or could not be reached.
 * `unavailable`: Nyx answered with something else that is not a result. `gone`: the page is not there or not visible to this
 * owner any more (Nyx says 404 for both).
 */
export const NyxReadResultFrame = frame('nyx.read_result', {
  request_id: Ulid,
  state: z.enum(['ok', 'signed_in', 'signed_out', 'expired', 'timeout', 'unavailable', 'gone']),
  url: z.string().max(2000).optional(),
  items: z
    .array(z.object({ ...Ref, snippet: z.string().max(NYX_SNIPPET_MAX) }))
    .max(NYX_RESULTS_MAX)
    .optional(),
  page: z
    .object({
      ...Ref,
      body: z.string().max(NYX_BODY_MAX),
      source: z.string().max(500).nullable(),
      version: z.number().int().min(0),
    })
    .optional(),
  agents: z.array(NyxAgentRow).max(200).optional(),
})
