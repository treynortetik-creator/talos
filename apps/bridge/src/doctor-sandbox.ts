// talos-app doctor's row for the opt-in OS sandbox ("Extra lock on protected files", guards/os-sandbox.ts): off, or on with every
// protected file as it must be. A file with another name (a hard link) or a symlink in its place makes the next start refuse.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Check } from './doctor-checks.ts'
import { guardsFile } from './guards/main-launch.ts'
import { defaultClaudeDir, osSandboxPreflight, readOsSandboxSwitch } from './guards/os-sandbox.ts'
import { folderLaunchProblem } from './guards/os-sandbox-folder.ts'

export function osSandboxCheck(home: string, folder?: string): Check {
  const name = 'OS sandbox'
  if (!readOsSandboxSwitch(home))
    return { level: 'ok', name, detail: 'off (the extra lock on protected files is not turned on)' }
  const bad =
    osSandboxPreflight(home) ??
    (folder ? folderLaunchProblem(folder, defaultClaudeDir(homedir()), true, { talosHome: home }) : null)
  return bad
    ? { level: 'FAIL', name, detail: `on, and a start is refused: ${bad}` }
    : {
        level: 'ok',
        name,
        detail:
          'on; the protected files each have one name and the folder settings leave the lock alone, so a start goes ahead inside the sandbox',
      }
}

/**
 * With the OS sandbox on, the settings Talos launches with must not let a session's Bash reach Talos's own socket: by default the
 * sandbox blocks Unix sockets, and `allowAllUnixSockets` (or an `allowUnixSockets` entry that is `run/hub.sock` or a folder above it)
 * lifts that. Only said, never stripped: the owner may have a reason. One warn row, or none.
 */
export function osSandboxSocketCheck(home: string): Check | undefined {
  if (!readOsSandboxSwitch(home)) return undefined
  let net: { allowAllUnixSockets?: unknown; allowUnixSockets?: unknown } | undefined
  try {
    const s = JSON.parse(readFileSync(guardsFile(home), 'utf8')) as { sandbox?: { network?: typeof net } }
    net = s.sandbox?.network
  } catch {
    return undefined // no settings file, or not readable: the row for the sandbox itself says what is wrong
  }
  const sock = join(home, 'run', 'hub.sock')
  const covers = (e: unknown) =>
    typeof e === 'string' && e !== '' && (sock === e || sock.startsWith(`${e.replace(/\/$/, '')}/`))
  const open =
    net?.allowAllUnixSockets === true || (Array.isArray(net?.allowUnixSockets) && net.allowUnixSockets.some(covers))
  return open
    ? {
        level: 'warn',
        name: 'OS sandbox Unix sockets',
        detail:
          "Your sandbox settings let sessions reach Talos's own socket (allowAllUnixSockets or allowUnixSockets). Sessions can then ask Talos for what Main can.",
      }
    : undefined
}
