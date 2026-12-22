// What `talos-app init --relay-url` says about a bridge that is already running: whether it will pick the relay up by itself.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readJsonFile } from './fsutil.ts'
import { type BridgeLiveness, bridgeLiveness } from './status-file.ts'
import { lockHolder, SUPERVISOR_FILES } from './supervisor/lock.ts'
import { readSupervisorConfig } from './supervisor/main-config.ts'

export const RELAY_PICKED_UP_LINE =
  'The running Talos bridge connects to this relay by itself in a few seconds (Main keeps running; nothing to restart).'
export const RELAY_NEXT_START_LINE = 'Talos picks the relay up on its next start.'

/** What the line reads from the machine; a test passes its own. */
export type RelayLineFacts = {
  /** The supervisor's status phase (`supervisor-status.json`), undefined when unreadable. */
  phase: () => string | undefined
  /** The hosted bridge's own status file (`status.json`): live only while its process is up and still writing. */
  bridge: () => BridgeLiveness
}

const machineFacts = (home: string): RelayLineFacts => ({
  phase: () => readJsonFile<{ phase?: unknown }>(join(home, SUPERVISOR_FILES.status))?.phase as string | undefined,
  bridge: () => bridgeLiveness(join(home, 'status.json'), Date.now()),
})

/**
 * A supervisor that hosts Main's bridge on the SDK relaunches that bridge once it sees the relay (local-only.ts watchForRelay).
 * That happens only while Main is up and the hosted bridge is running without a relay: with SDK Main stopped the supervisor
 * hosts nothing, and after `main_bridge_restart_slowed` the bridge process is gone (its status file reads dead)
 * until the next slow try, up to 15 minutes on. A start is the quick way out of both.
 */
export function relayPickupLine(
  home: string,
  userHome: string = homedir(),
  facts: RelayLineFacts = machineFacts(home),
): string {
  if (!lockHolder(home)) return RELAY_NEXT_START_LINE
  const cfg = readSupervisorConfig(home, userHome, undefined, () => {})
  if ('error' in cfg || cfg.runtime !== 'sdk') return RELAY_NEXT_START_LINE
  const phase = facts.phase()
  if (phase === undefined || phase === 'stopped' || phase === 'idle') return RELAY_NEXT_START_LINE
  const bridge = facts.bridge()
  return bridge.state === 'live' && !bridge.relayConnected ? RELAY_PICKED_UP_LINE : RELAY_NEXT_START_LINE
}
