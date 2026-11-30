// The rest of the CLI's agent rules for a request on hub.sock (R0754, round 3). The hub cannot tell the owner's terminal from an
// agent that skips the command, so the rules hold for every request, owner included (decided by Pantheon): the settings lock for a
// device removal, the outside-text rule and the "device his latest message came from" rule, in the CLI's own words. They are the
// same functions `agent-cli.ts` runs, fed from the bridge's own records.

import { revokeRefusal, sessionThreads } from '../agent-cli.ts'
import { outsideRefusalForCli } from '../agent-quiet.ts'
import { LAST_DEVICE } from '../cli-ops.ts'
import type { BridgeContext } from '../context.ts'
import { SETTINGS_LOCKED } from '../trust.ts'

/** The CLI command each gated operation is. Delete and list are not gated by the outside-text rule, as in the CLI. */
const GATED: Record<string, string> = {
  peer_create: 'peer create',
  peer_rotate: 'peer rotate',
  peer_link_mint: 'peer link',
  devices_revoke: 'devices revoke',
}

export function cliParityRefusal(
  ctx: BridgeContext,
  op: string,
  args: Record<string, unknown>,
): { code: string; message: string } | undefined {
  // peers are locked by the operation table; removing a device is locked here, with the settings line the CLI prints
  if (op === 'devices_revoke' && ctx.config.config.settings_lock === true)
    return { code: 'settings_locked', message: SETTINGS_LOCKED }
  const name = GATED[op]
  if (!name) return undefined
  const outside = outsideRefusalForCli(ctx.store, ctx.clock.now(), sessionThreads(ctx.paths.home, ctx.config.config))
  if (outside) return { code: 'outside_text', message: `talos-app ${name}: ${outside}` }
  if (op !== 'devices_revoke') return undefined
  // the command has marked the device revoked here before it asks, so it is judged as if it were not
  const why = revokeRefusal(ctx.paths.devicesJson, typeof args.id === 'string' ? args.id : undefined, ctx.store, {
    marked: true,
  })
  return why ? { code: why === LAST_DEVICE ? 'last_device' : 'revoke_refused', message: why } : undefined
}
