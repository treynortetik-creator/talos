// Which thread is the fleet lead, on its own so that the supervisor's and the fleet's mode reads can both ask.
import { type AgentConfigT, threadSessionMode } from '@talos-app/protocol'

/** The thread that is the fleet lead: the first live thread with its own session that the owner marked `fleet_lead`. */
export function fleetLeadThread(config: AgentConfigT): string | undefined {
  return config.threads.find(
    (t) => !t.archived && t.session_opts?.fleet_lead === true && threadSessionMode(config, t.id) === 'dedicated',
  )?.id
}

/**
 * A thread is marked `fleet_lead` and no thread session can lead (`noWorkers`: there are none at all), so Main is the lead and
 * stays in a terminal unless the owner opted in. Takes config.json as read, whatever is in it.
 */
export function mainNeedsFleetPane(config: AgentConfigT | undefined, noWorkers: boolean): boolean {
  if (config?.sdk_fleet_leads === true) return false
  if (!Array.isArray(config?.threads) || !config.threads.some((t) => t?.session_opts?.fleet_lead === true)) return false
  return noWorkers || !fleetLeadThread({ ...config, threads: config.threads.filter((t) => t && typeof t === 'object') })
}
