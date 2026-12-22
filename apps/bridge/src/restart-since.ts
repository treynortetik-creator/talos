// A restart tap the owner signed BEFORE the agent's last restart asked about an agent that is gone: acting on it would restart the
// new one, once for every tap that waited somewhere (the relay's queue, a hung bridge, a relay that kept one back). Read by both ways
// a tap comes in: the bridge (agent-recover.ts) and the supervisor's helper (supervisor/phone-restart.ts). The Mac app alone would
// still judge such a tap as an agent's request, and may restart on it.
import { join } from 'node:path'
import { MAIN_RESTART_CHECK_FILE, MAIN_RESTART_CHECK_MAX_BYTES, MainRestartCheckFile } from '@talos-app/protocol'
import { readSmallFile } from './small-file.ts'
import { RESTART_PROOF_MARK_FILE, RESTART_PROOF_MAX_FUTURE_MS, readProofMark } from './supervisor/restart-proof.ts'

/** When the agent last came back from a restart asked for, unix ms, or null. */
function cameBackAt(home: string): number | null {
  const f = readSmallFile(join(home, MAIN_RESTART_CHECK_FILE), MAIN_RESTART_CHECK_MAX_BYTES)
  if (f.kind !== 'data') return null
  try {
    const last = MainRestartCheckFile.parse(JSON.parse(f.text)).last
    return last?.outcome === 'came_back' ? Date.parse(last.at) : null
  } catch {
    return null
  }
}

/**
 * Was the agent restarted after this tap was signed? By the newest owner's tap acted on (restart-proof-mark.json, the phone's clock),
 * or by the time it came back from any restart asked for (main-restart-check.json, this Mac's clock). A time further ahead than an
 * honest one can be says nothing: such a file must not shut the owner's phone out.
 */
export function restartedSince(home: string, signedAt: string, nowMs: number): boolean {
  const signed = Date.parse(signedAt)
  const mark = readProofMark(join(home, RESTART_PROOF_MARK_FILE))
  if (mark !== null && mark <= nowMs + RESTART_PROOF_MAX_FUTURE_MS && signed <= mark) return true
  const back = cameBackAt(home)
  return back !== null && back <= nowMs && signed <= back
}
