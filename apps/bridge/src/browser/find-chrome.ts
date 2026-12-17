// Where Chrome for Testing is installed. Plain Node APIs only: the end-to-end test asks the same question the bridge does.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** The newest Chrome for Testing under the owner's Talos folder, or null. */
export function findChromeForTesting(userHome: string): string | null {
  const root = join(userHome, 'Library', 'Application Support', 'Talos', 'browsers', 'chrome')
  let versions: string[]
  try {
    versions = readdirSync(root)
  } catch {
    return null
  }
  // newest build first, by its number: a folder is `<platform>-<build>` (`mac_arm-159.0.8154.107`), and the platform word differs
  const build = (v: string) => v.replace(/^[^0-9]*/, '')
  const newest = versions.sort((a, b) => build(b).localeCompare(build(a), 'en', { numeric: true }))
  const arch = process.arch === 'x64' ? ['x64', 'arm64'] : ['arm64', 'x64']
  for (const v of newest)
    for (const a of arch) {
      const bin = join(
        root,
        v,
        `chrome-mac-${a}`,
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      )
      if (existsSync(bin)) return bin
    }
  return null
}
