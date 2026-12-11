// The socket NyxReadClient: one signed `nyx.read` per call, the answer routed back by `request_id` (askRead). The relay carries the
// answer and could write anything into it, so it is parsed against the frame's own schema before the screen sees it. An offline
// Mac rejects `mac_offline` (askRead), so it is never shown as "signed out".
import { NyxReadResultFrame, newUlid } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { NyxReadClient, NyxReadResult } from './v2Client.ts'

export type SocketNyxReadDeps = {
  /** Signs and sends `frame`, resolves with the `nyx.read_result` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
}

export function createSocketNyxRead(d: SocketNyxReadDeps): NyxReadClient {
  const call = async (body: Record<string, unknown>): Promise<NyxReadResult> => {
    const raw = await d.ask({ type: 'nyx.read', request_id: newUlid(), ...body })
    // a state a newer Mac made up reads as "unavailable", with nothing that came alongside it, rather than as a failed answer
    const known = (NyxReadResultFrame.shape.state.options as readonly unknown[]).includes(raw.state)
    const r = NyxReadResultFrame.safeParse(
      known
        ? raw
        : { ...raw, state: 'unavailable', items: undefined, page: undefined, url: undefined, agents: undefined },
    )
    if (!r.success) throw new TalosClientError('bad_frame', 'Your Mac sent an answer from Nyx this app cannot read.')
    const { state, url, items, page, agents } = r.data
    return {
      state,
      ...(url ? { url } : {}),
      ...(items ? { items } : {}),
      ...(page ? { page } : {}),
      ...(agents ? { agents } : {}),
    }
  }
  return {
    status: () => call({ op: 'status' }),
    signIn: () => call({ op: 'signin' }),
    search: (q) => call({ op: 'search', q }),
    open: (pageId) => call({ op: 'open', page_id: pageId }),
    signOut: () => call({ op: 'signout' }),
    agents: () => call({ op: 'agents' }),
    agentAdd: (agent, nyxUrl) => call({ op: 'agent_add', agent, nyx_url: nyxUrl }),
    agentRemove: (agent, nyxUrl) => call({ op: 'agent_remove', agent, nyx_url: nyxUrl }),
  }
}
