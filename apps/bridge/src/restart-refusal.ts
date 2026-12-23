// What the Mac app said about one restart request, read from its status file (main-restart-check.json). Both ways a phone tap reaches the
// Mac use it: the supervisor's helper (supervisor/phone-restart.ts, bridge down) and the bridge (agent-recover.ts, bridge up).
import { join } from 'node:path'
import {
  type HelperRestartOutcomeT,
  MAIN_RESTART_CHECK_FILE,
  MAIN_RESTART_CHECK_MAX_BYTES,
  MainRestartCheckFile,
} from '@talos-app/protocol'
import { readSmallFile } from './small-file.ts'

/** Whoever runs the agent refused this request: why, in the phone's terms. Null while it says nothing of the kind. */
export function refusalOf(home: string, controlId: string): HelperRestartOutcomeT | null {
  const f = readSmallFile(join(home, MAIN_RESTART_CHECK_FILE), MAIN_RESTART_CHECK_MAX_BYTES)
  if (f.kind !== 'data') return null
  try {
    const last = MainRestartCheckFile.parse(JSON.parse(f.text)).last
    if (last?.control_id !== controlId || last.outcome !== 'refused') return null
    return last.detail === 'owner_stopped' || last.detail === 'too_soon' ? last.detail : 'refused'
  } catch {
    return null
  }
}
