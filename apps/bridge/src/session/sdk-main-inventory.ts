// SDK Main's `/` list on its way to the app. Main's host (supervisor/main-sdk.ts) is its own process: it writes the command list its
// session has (`supportedCommands()`, or the `commands` an SDK `commands_changed` push brings) as an inventory file, stamped with the
// run's epoch. The bridge reads that file on its poll and sends the same `session.inventory` frame the tmux mod's list goes in, so the
// app's picker needs nothing new. A file of another run is never read, and a bridge that finds no live Main sends nothing.
import { join } from 'node:path'
import { SESSION_INVENTORY_SAME_FEATURE, SessionInventory, type SessionInventoryT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import * as frames from '../frames-out.ts'
import { fileStamp, writeJsonAtomic } from '../fsutil.ts'
import { sdkMainState } from '../main-wake.ts'
import { readSmallFile } from '../small-file.ts'

export const MAIN_INVENTORY_FILE = 'run/main-sdk-inventory'
/** The most the bridge reads of that file (the host writes far less). */
const MAIN_INVENTORY_MAX_BYTES = 256 * 1024
/** An unchanged list is sent again this often, so a relay that restarted learns it (the mod's list does the same). */
export const MAIN_INVENTORY_BEAT_MS = 60_000

export { commandsOfMessage } from '../sdk-thread/command-inventory.ts' // shared with the thread runner (sdk-thread/command-share.ts)

/** Host side: the list Main's session has now, for the run `epoch`. False when it could not be written. */
export function writeMainInventory(home: string, epoch: string, inventory: SessionInventoryT): boolean {
  try {
    writeJsonAtomic(join(home, MAIN_INVENTORY_FILE), { epoch, inventory }, 0o600)
    return true
  } catch {
    return false
  }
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
 * The list a typed command is judged against on SDK Main: the session's own list as it is, each row with its real source. A
 * typed command is checked on (name, source), so a skill is typed only as the skill the list shows, and a name the session does
 * not list fails.
 */
export function typedCheckInventory(ctx: BridgeContext): SessionInventoryT | undefined {
  const now = ctx.clock.now()
  return readMainInventory(ctx.paths.home, sdkMainState(ctx.paths.home, now)?.epoch)
}

/** Sends Main's list to the app when it changed, and on a beat again, or that it is the same (SESSION_INVENTORY_SAME_FEATURE). Run from the bridge's poll; never throws. */
export class MainInventoryFeed {
  private sent = ''
  private sentId = ''
  private sentAt = Number.NEGATIVE_INFINITY

  private features: readonly string[] = []
  /** The last list read, and the file and run it came from: not read again while both are the same. A failed read is never kept. */
  private kept: { from: string; list: SessionInventoryT } | undefined

  constructor(private readonly ctx: BridgeContext) {}

  /** The relay's `ready.features`: whether it reads `supported_models`. */
  setRelayFeatures(features: readonly string[]): void {
    this.features = features
    this.sent = ''
  }

  /** The relay does not have the list of this frame: it goes whole at the next poll. */
  resend(ids: readonly string[]): void {
    if (ids.includes(this.sentId)) this.sent = ''
  }

  tick(): void {
    const { ctx } = this
    if (ctx.mode !== 'live' || !ctx.env?.mainSdk) return
    try {
      const now = ctx.clock.now()
      const epoch = sdkMainState(ctx.paths.home, now)?.epoch
      const from = `${epoch} ${fileStamp(join(ctx.paths.home, MAIN_INVENTORY_FILE))}`
      const read = this.kept?.from === from ? this.kept.list : readMainInventory(ctx.paths.home, epoch)
      if (!read) return
      this.kept = { from, list: read }
      const inv = frames.wireInventory(read, this.features)
      const key = frames.inventoryKey(inv)
      if (key === this.sent && now - this.sentAt < MAIN_INVENTORY_BEAT_MS) return
      const same = key === this.sent && this.features.includes(SESSION_INVENTORY_SAME_FEATURE)
      const frame = same
        ? frames.sessionInventorySameFrame(now, { main: this.sentId })
        : frames.sessionInventoryFrame(now, { ...inv, at: new Date(now).toISOString() })
      if (ctx.transport.sendEphemeral(frame)) {
        this.sent = key
        if (!same) this.sentId = frame.id
        this.sentAt = now
      }
    } catch (e) {
      ctx.log.warn('main inventory not sent', { error: (e as Error).message })
    }
  }
}
