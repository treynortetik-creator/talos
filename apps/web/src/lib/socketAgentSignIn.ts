// The socket AgentSignInClient: one signed `agent.signin` per call, the answer routed back by `request_id` (askRead). The relay carries the
// answer and could write anything into it, so it is parsed against the frame's own schema, a link that is not the agent's own sign-in
// page is no answer at all, and a device that knows the Mac's key leaves out a link or code the Mac did not sign for this very request: with
// somebody else's code the owner would let them into their account. A device paired before the key was kept shows them unchecked: without
// that nobody could sign in from it away from the Mac.
import { AGENT_SIGNIN_ORIGINS, AgentSignInResultFrame, agentSignInProven, newUlid } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { AgentSignInClient, AgentSignInStatus } from './v2Client.ts'

export type SocketAgentSignInDeps = {
  /** Signs and sends `frame`, resolves with the `agent.signin_result` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
  /** The fingerprint of the Mac's key as this device learned it when it was paired; undefined when it never did. */
  macKey(): Promise<string | undefined>
}

export function createSocketAgentSignIn(d: SocketAgentSignInDeps): AgentSignInClient {
  const ask = async (
    agent: string,
    op: string,
    more: { here?: boolean; code?: string } = {},
  ): Promise<AgentSignInStatus> => {
    const request_id = newUlid()
    const r = AgentSignInResultFrame.safeParse(await d.ask({ type: 'agent.signin', request_id, agent, op, ...more }))
    const url = r.data?.url
    if (!r.success || r.data.agent !== agent || (url && !AGENT_SIGNIN_ORIGINS.includes(originOf(url))))
      throw new TalosClientError('bad_frame', 'Your Mac sent an answer the app could not read.')
    const { phase, fetch_mb, done_mb, code, message } = r.data
    const secret = Boolean(url || code)
    const fp = secret ? await d.macKey().catch(() => null) : undefined // null: it may know the key and could not read it
    const shown = secret && (fp === undefined || (await agentSignInProven({ ...r.data, request_id }, fp ?? undefined)))
    return {
      phase,
      ...(fetch_mb === undefined ? {} : { fetchMb: fetch_mb }),
      ...(done_mb === undefined ? {} : { doneMb: done_mb }),
      ...(shown && url ? { url } : {}),
      ...(shown && code ? { code } : {}),
      ...(secret && !shown ? { unproven: true } : {}),
      ...(message ? { message } : {}),
    }
  }
  return {
    status: (agent) => ask(agent, 'status'),
    start: (agent, here) => ask(agent, 'start', { here }),
    code: (agent, code) => ask(agent, 'code', { code }),
    cancel: (agent) => ask(agent, 'cancel'),
    signOut: (agent) => ask(agent, 'signout'),
  }
}

const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : '')
