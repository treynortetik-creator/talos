// The doctor's row for the bun the background helper (the com.talos.supervise LaunchAgent) starts (#2428).
import { join } from 'node:path'
import type { Check } from './doctor-checks.ts'
import { readOr } from './relay-local-core.ts'
import { plistBunState, plistHome, SUPERVISE_PLIST, sameHome } from './supervisor/launchd.ts'

/** undefined off a Mac, with no helper installed, or when the helper serves another Talos home. */
export function helperBunCheck(home: string, userHome: string, platform: string = process.platform): Check | undefined {
  if (platform !== 'darwin') return undefined
  const plist = readOr(join(userHome, 'Library/LaunchAgents', SUPERVISE_PLIST))
  const served = plistHome(plist)
  if (served === undefined || !sameHome(served, home)) return undefined
  const s = plistBunState(plist)
  return s && { name: "background helper's bun", ...s }
}
