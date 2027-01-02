// The rest of the CLI's agent rules for a request on hub.sock (R0754, round 3). The hub cannot tell the owner's terminal from an
// agent that skips the command, so the rules hold for every request, owner included (decided by Pantheon), except that a request that says it
// came from a real terminal skips the outside-text rule, as the CLI does: the settings lock for a
// device removal, the outside-text rule and the "device his latest message came from" rule, in the CLI's own words. They are the
// same functions `agent-cli.ts` runs, fed from the bridge's own records.

import { revokeRefusal, sessionThreads } from '../agent-cli.ts'
import { outsideVerdictForCli } from '../agent-quiet.ts'
import { spokenBlocksAsk, spokenRefusal } from '../always-allow.ts'
import { LAST_DEVICE } from '../cli-ops.ts'
import { type BridgeContext, postSystemNotice } from '../context.ts'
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
  o: {
    /** Told the notice when the outside-text rule lets the op through with a warning. */
    warn?: (line: string) => void
    /** The line said it came from a real terminal. */
    terminal?: boolean
  } = {},
): { code: string; message: string } | undefined {
  // peers are locked by the operation table; removing a device is locked here, with the settings line the CLI prints
  if (op === 'devices_revoke' && ctx.config.config.settings_lock === true)
    return { code: 'settings_locked', message: SETTINGS_LOCKED }
  // a link that lets a device send to Talos meets no lock and no outside-text rule: it only waits like every ask
  const link = op === 'share_mint' ? 'share shortcut' : op === 'share_revoke' ? 'share revoke' : undefined
  if (link)
    return !o.terminal && spokenBlocksAsk(ctx) ? { code: 'spoken_words', message: spokenRefusal(link) } : undefined
  const preparing = op === 'peer_create' && args.for_link === true
  const name = preparing ? 'peer link' : GATED[op]
  if (!name) return undefined
  // as in agent-cli.ts: asking for a link code only ever warns, the others wait like every ask (always-allow.ts)
  const spoken = name !== 'peer link' && spokenBlocksAsk(ctx)
  if (spoken && !o.terminal) return { code: 'spoken_words', message: spokenRefusal(name) }
  const outside = outsideVerdictForCli(
    ctx.store,
    ctx.clock.now(),
    sessionThreads(ctx.paths.home, ctx.config.config),
    name,
  )
  if (o.terminal) {
    // as in agent-cli.ts: a terminal is the owner's own and skips the outside-text check (a tty can be faked, which is accepted there too); logged so it is visible
    ctx.log.info('agent cli', { session: 'hub', command: name, outcome: 'terminal' })
    // the flag is the caller's word: when it overrode a refusal or warning, the owner is told, so a faked one is never silent
    if (!preparing && (spoken || outside.refusal || outside.warning)) {
      const who = typeof args.name === 'string' ? ` for "${args.name}"` : ''
      const why =
        outside.refusal || outside.warning
          ? `while outside text${outside.overridden ? ` in thread ${outside.overridden}` : ''} had come in since you last spoke`
          : 'within two hours of you speaking in Hands-free'
      // the Mac app's own Remove is a terminal run too, and nothing here tells the two apart: this line has to be right for both
      const line =
        op === 'devices_revoke'
          ? `A device removal was started ${why}. If that wasn't you, check Settings, under Account & devices.`
          : `"${name}"${who} ran from a terminal ${why}. If that was not you at your own terminal, check what it did.`
      void postSystemNotice(ctx, line).catch((e) =>
        ctx.log.warn('outside-text notice not posted', { error: (e as Error).message }),
      )
    }
  } else {
    if (outside.refusal) return { code: 'outside_text', message: `talos-app ${name}: ${outside.refusal}` }
    if (outside.warning) {
      // the same audit outcome the CLI writes for a warned agent run (agent-cli.ts agentCliRefusal)
      ctx.log.info('agent cli', { session: 'hub', command: name, outcome: 'warned' })
      // A new inbox and the code are two calls. Tell the owner once, when the code is requested.
      if (preparing) return undefined
      o.warn?.(name === 'peer link' ? outside.warning : `talos-app ${name}: ${outside.warning}`)
      // the owner is told too, in the bridge's usual notice line (the warning above reaches only the agent)
      const who = typeof args.name === 'string' ? ` for "${args.name}"` : ''
      void postSystemNotice(
        ctx,
        name === 'peer link'
          ? outside.warning
          : `An agent ran "${name}"${who} while outside text in thread ${outside.overridden ?? 'unknown'} had come in since you last spoke there. It went ahead because you spoke a moment ago. If that was not you, check what it did.`,
      ).catch((e) => ctx.log.warn('outside-text notice not posted', { error: (e as Error).message }))
    }
  }
  if (op !== 'devices_revoke') return undefined
  // the command has marked the device revoked here before it asks, so it is judged as if it were not
  const why = revokeRefusal(ctx.paths.devicesJson, typeof args.id === 'string' ? args.id : undefined, ctx.store, {
    marked: true,
    hub: true,
  })
  return why ? { code: why === LAST_DEVICE ? 'last_device' : 'revoke_refused', message: why } : undefined
}
