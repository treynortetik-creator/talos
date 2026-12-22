// The hub's answer to a headersHelper that asks for its agent's Nyx header. The helper is a child of the agent's own Claude Code, so
// the proof is the kernel's word about who is at the other end of the socket: its pid must sit inside the process tree of the pid
// Talos recorded for THAT agent (Main's session, a pane's process, or the SDK child). A name or an id the helper sends proves nothing.
import { supervisorFresh, threadSessionMode } from '@talos-app/protocol'
import { z } from 'zod'
import type { BridgeContext } from '../context.ts'
import { peerInProcessTree } from '../permission/always-tools.ts'
import { hostedSdkWorker } from '../sdk-thread/live-worker.ts'
import type { WorkersReader } from '../worker/files.ts'

export const NyxHeaderLine = z.looseObject({
  t: z.literal('nyx_header'),
  id: z.string().min(1).max(64),
  agent: z.string().min(1).max(64),
})

export type NyxHeaderDeps = {
  ctx: BridgeContext
  workers: WorkersReader
  /** Main's Claude Code pids (the first is the session's), as the permission relay knows them. */
  mainPids: () => readonly number[]
  ppidOf?: (pid: number) => number | undefined
}

/** The pid at the top of an agent's own process tree, or undefined when it is not running or not known for certain. */
export function agentRoot(d: NyxHeaderDeps, agent: string): number | undefined {
  const { ctx } = d
  if (agent === 'main') return d.mainPids()[0]
  if (threadSessionMode(ctx.config.config, agent) !== 'dedicated') return undefined
  const file = d.workers.read()
  const pane = supervisorFresh(file, ctx.clock.now()) ? file?.threads[agent] : undefined
  // The reader merges the SDK runner's entries in; those are only a record, so an SDK child is proven by its parent and start time
  // An unreadable pane entry in workers.json refuses the header on purpose: nothing can prove which process the thread runs in
  if (pane && pane.runtime !== 'sdk' && pane.pane_pid > 1) return pane.pane_pid
  return hostedSdkWorker(ctx.paths.home, agent, ctx.clock.now()).entry?.pane_pid
}

export async function nyxHeader(
  d: NyxHeaderDeps,
  peer: number | undefined,
  raw: unknown,
): Promise<{ t: 'nyx_header_result'; id: string; ok: boolean; code?: string; token?: string }> {
  const m = NyxHeaderLine.safeParse(raw)
  const id = m.success ? m.data.id : ''
  const no = (code: string) => ({ t: 'nyx_header_result' as const, id, ok: false, code })
  if (!m.success) return no('bad_frame')
  const { ctx } = d
  if (ctx.mode !== 'live' || !ctx.nyxAgents) return no('not_live')
  const root = agentRoot(d, m.data.agent)
  if (root === undefined || !peerInProcessTree(peer, root, d.ppidOf)) {
    ctx.log.security('hub: nyx header refused', { code: 'not_owner', agent: m.data.agent.slice(0, 40) })
    return no('not_owner')
  }
  const r = await ctx.nyxAgents.mint(m.data.agent)
  return r.ok ? { t: 'nyx_header_result', id, ok: true, token: r.token } : no(r.code)
}
