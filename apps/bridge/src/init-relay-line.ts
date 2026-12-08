// What `talos-app init --relay-url` says about a bridge that is already running: whether it will pick the relay up by itself.
import { homedir } from 'node:os'
import { lockHolder } from './supervisor/lock.ts'
import { readSupervisorConfig } from './supervisor/main-config.ts'

export const RELAY_PICKED_UP_LINE =
  'The running Talos bridge connects to this relay by itself in a few seconds (Main keeps running; nothing to restart).'
export const RELAY_NEXT_START_LINE = 'Talos picks the relay up on its next start.'

/** A supervisor that hosts Main's bridge on the SDK relaunches it once it sees the relay (local-only.ts watchForRelay); anything else needs a start. */
export function relayPickupLine(home: string, userHome: string = homedir()): string {
  if (!lockHolder(home)) return RELAY_NEXT_START_LINE
  const cfg = readSupervisorConfig(home, userHome, undefined, () => {})
  return 'error' in cfg || cfg.runtime !== 'sdk' ? RELAY_NEXT_START_LINE : RELAY_PICKED_UP_LINE
}
