// SDK Main's `/` list on its way to the app. Main's host (supervisor/main-sdk.ts) is its own process: it writes the command list its
// session has (`supportedCommands()`, or the `commands` an SDK `commands_changed` push brings) as an inventory file, stamped with the
// run's epoch. The bridge reads that file on its poll and sends the same `session.inventory` frame the tmux mod's list goes in, so the
// app's picker needs nothing new. A file of another run is never read, and a bridge that finds no live Main sends nothing.
import { join } from 'node:path'
import { SessionInventory, type SessionInventoryT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import * as frames from '../frames-out.ts'
import { writeJsonAtomic } from '../fsutil.ts'
import { sdkMainState } from '../main-wake.ts'
import type { SdkSlashCommand } from '../sdk-thread/command-inventory.ts'
import { initCommandNames } from '../sdk-thread/slash.ts'
import { readSmallFile } from '../small-file.ts'

export const MAIN_INVENTORY_FILE = 'run/main-sdk-inventory'
/** The most the bridge reads of that file (the host writes far less). */
const MAIN_INVENTORY_MAX_BYTES = 256 * 1024
/** An unchanged list is sent again this often, so a relay that restarted learns it (the mod's list does the same). */
export const MAIN_INVENTORY_BEAT_MS = 60_000

/**
 * Host side: the commands an SDK system message gives. A `commands_changed` push (and the start's initialization result) carries the
 * whole list (the SDK says to replace the cached one with a push); an `init` message is answered by asking the session
 * (`supportedCommands()`), else by the names it lists (`slash_commands` and `skills`).
 */
export async function commandsOfMessage(
  q: { supportedCommands?: () => Promise<unknown> },
  msg: { subtype?: unknown; commands?: unknown; slash_commands?: unknown; skills?: unknown },
  within: <T>(p: Promise<T>) => Promise<T>,
): Promise<SdkSlashCommand[]> {
  if (Array.isArray(msg.commands)) return msg.commands
  const live = q.supportedCommands ? await within(q.supportedCommands()).catch(() => null) : null
  if (Array.isArray(live)) return live
  return [...initCommandNames(msg.slash_commands), ...initCommandNames(msg.skills)].map((name) => ({ name }))
}

/** Host side: the list Main's session has now, for the run `epoch`. */
export function writeMainInventory(home: string, epoch: string, inventory: SessionInventoryT): void {
  writeJsonAtomic(join(home, MAIN_INVENTORY_FILE), { epoch, inventory }, 0o600)
}

/** Bridge side: the list of the run `epoch`, or nothing (no file, another run's, or one that does not fit the type). */
export function readMainInventory(home: string, epoch: string | undefined): SessionInventoryT | undefined {
  if (!epoch) return undefined
  const file = readSmallFile(join(home, MAIN_INVENTORY_FILE), MAIN_INVENTORY_MAX_BYTES)
  if (file.kind !== 'data') return undefined // absent, a link, or past the cap: never read
  let got: { epoch?: unknown; inventory?: unknown } | undefined
  try {
    got = JSON.parse(file.text)
  } catch {
    return undefined
  }
  if (got?.epoch !== epoch) return undefined
  const parsed = SessionInventory.safeParse(got.inventory)
  return parsed.success ? parsed.data : undefined
}

/**
 * The list a typed command is judged against on SDK Main. The app sends a typed command as `type_command` with the source
 * `builtin` (its control frame has no other), and the protocol's check lets a typed command through only when the list holds it
 * as a built-in. Every name Main's session lists is a command it types into its own stream, so each row is read as a built-in here.
 * Nothing else is loosened: a name the session does not list still fails.
 */
export function typedCheckInventory(ctx: BridgeContext): SessionInventoryT | undefined {
  const now = ctx.clock.now()
  const inv = readMainInventory(ctx.paths.home, sdkMainState(ctx.paths.home, now)?.epoch)
  return (
    inv && {
      ...inv,
      commands: inv.commands.map((c) => ({ ...c, source: 'builtin' as const, route: 'local_only' as const })),
    }
  )
}

/** Sends Main's list to the app when it changed, and again on a beat. Run from the bridge's poll; never throws. */
export class MainInventoryFeed {
  private sent = ''
  private sentAt = Number.NEGATIVE_INFINITY

  constructor(private readonly ctx: BridgeContext) {}

  tick(): void {
    const { ctx } = this
    if (ctx.mode !== 'live' || !ctx.env?.mainSdk) return
    try {
      const now = ctx.clock.now()
      const inv = readMainInventory(ctx.paths.home, sdkMainState(ctx.paths.home, now)?.epoch)
      if (!inv) return
      const key = JSON.stringify(inv.commands)
      if (key === this.sent && now - this.sentAt < MAIN_INVENTORY_BEAT_MS) return
      this.sent = key
      this.sentAt = now
      ctx.transport.sendEphemeral(frames.sessionInventoryFrame(now, { ...inv, at: new Date(now).toISOString() }))
    } catch (e) {
      ctx.log.warn('main inventory not sent', { error: (e as Error).message })
    }
  }
}
