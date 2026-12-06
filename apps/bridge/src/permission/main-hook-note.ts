// What the main stop line (router/main-stop.ts) learns from one permission hook request, when that hook is PROVEN to be Main's own: made by
// claude itself (the first of the bridge's session pids, not an ancestor of it) and with a socket peer at most two parents under that claude (so not a nested claude's hook), never the pid
// the hook reports about itself alone. A thread session's hook (it has a thread) never counts. The session record is kept only while the
// mod is not live (the mod names Main's session itself). A prompt the relay declined stays at Main's terminal, so the step is held.
// When Main runs on the SDK (the bridge's own launch says so) there is no pane to prove it by: the claude must then also be the child the
// supervisor's SDK host recorded (its live record), still under the supervisor that workers.json records. Anything else is refused. A bridge that is not Main-on-SDK keeps the rule above.
import type { BridgeContext } from '../context.ts'
import { noteMainDeclined, noteMainSession } from '../router/main-stop-wiring.ts'
import { readMainLive } from '../sdk-thread/main-ask-proof.ts'
import { ppidViaPs } from './always-tools.ts'
import { childUnderSupervisor, recordedSupervisor } from './main-sdk-proof.ts'
import type { HookDecision, HookRequest } from './relay-types.ts'

/** `none` answers that do NOT leave a prompt waiting at Main's terminal: the hook left, the prompt ended, or the relay card answers it. */
const PROMPT_OVER = new Set(['hook_gone', 'prompt_over', 'relay_carries_it'])

/** The hook runs as claude's child or its grandchild (hook, then a shell, then claude): a peer further down is something else, such as a nested claude's hook. */
const MAX_HOPS = 2

/** Is `peer` claude itself or at most MAX_HOPS parents below it? */
function closeUnder(peer: number | undefined, claude: number, ppidOf: (pid: number) => number | undefined): boolean {
  let pid = peer
  for (let hops = 0; hops <= MAX_HOPS && pid !== undefined && pid > 1; hops++) {
    if (pid === claude) return true
    pid = ppidOf(pid)
  }
  return false
}

/** Main on the SDK: the supervisor's host is running Main (its live record), and the claude is the child it recorded, still the supervisor's own. */
function sdkChildProved(
  ctx: BridgeContext,
  claude: number,
  ppidOf: (pid: number) => number | undefined,
  alive: ((pid: number) => boolean) | undefined,
): boolean {
  const live = readMainLive(ctx.paths.home)
  if (!live) return false
  const supervisor = recordedSupervisor(ctx.paths.home, ctx.clock.now())
  return supervisor !== undefined && childUnderSupervisor(claude, live.child, supervisor, ppidOf, alive)
}

/** Never throws. `seams.alive` is a test seam for the liveness of a pid. */
export function noteMainHook(
  ctx: BridgeContext,
  req: HookRequest,
  r: HookDecision,
  sessionPids: readonly number[],
  ppidOf: (pid: number) => number | undefined = ppidViaPs,
  seams: { alive?: (pid: number) => boolean } = {},
): void {
  try {
    const claude = sessionPids[0]
    const declined = r.decision === 'none' && !PROMPT_OVER.has(r.reason)
    const record = !ctx.mod.liveState() && req.session_id !== undefined
    if (req.thread !== undefined || claude === undefined || req.pid !== claude || !(declined || record)) return
    if (!closeUnder(req.peer_pid, claude, ppidOf)) return
    if (ctx.env.mainSdk === true && !sdkChildProved(ctx, claude, ppidOf, seams.alive)) return
    if (record) noteMainSession(ctx, claude, req.session_id, req.transcript_path)
    if (declined) noteMainDeclined(ctx, req.session_id)
  } catch (e) {
    ctx.log.warn('main hook not noted', { error: (e as Error).message })
  }
}
