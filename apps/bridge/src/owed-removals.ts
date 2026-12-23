// A device removed on this computer while the server could not be asked (#1709). This computer refuses the device at once, but the relay
// still serves it until it is told. The removal is remembered in the bridge's own store, by the device's id, and the relay is asked again
// about once a minute until it answers. Only a removal that has passed the rules of `devices_revoke` (cli-ops.ts) gets here. It is never
// let go without a line to the owner. A phone paired again has a new key and so a new id: an old removal cannot reach it.
import type { BridgeContext } from './context.ts'
import { postSystemNotice } from './context.ts'
import { type RelayHttp, RelayHttpError } from './relay-http.ts'

const KEY = 'owed_removals'
export const REMOVAL_RETRY_MS = 60_000

/** The relay was asked and did not take the removal; it is remembered. */
export class RemovalOwedError extends Error {
  constructor() {
    super(
      "The server didn't answer, so that device isn't signed out there yet. This computer already refuses it. Talos tells the server as soon as it answers; you don't need to run this again.",
    )
  }
}

/** The relay's own "no such device": a 404 page of a proxy or a sleeping host does not say this. */
const unknownThere = (e: unknown) => e instanceof RelayHttpError && e.status === 404 && e.detail === 'not_found'
/** An answer that will not change: not a wait (408, 429), a key or clock that is off (401), or an address that is not the relay (404). */
const refusedForGood = (e: unknown) =>
  e instanceof RelayHttpError && e.status >= 400 && e.status < 500 && ![401, 404, 408, 429].includes(e.status)

export class OwedRemovals {
  private nextAt = 0
  /** The ids a call runs for now. */
  private readonly asking = new Set<string>()

  constructor(private readonly ctx: BridgeContext) {}

  private ids(): string[] {
    try {
      const v = JSON.parse(this.ctx.store.kvGet(KEY) ?? '[]') as unknown
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
    } catch {
      return []
    }
  }

  private save(id: string, owed: boolean): void {
    const rest = this.ids().filter((x) => x !== id)
    this.ctx.store.kvSet(KEY, JSON.stringify(owed ? [...rest, id] : rest))
  }

  /** The removal the owner just asked for. Remembered before the call, so a bridge that ends during it still owes it. */
  async revoke(id: string): ReturnType<RelayHttp['revokeDevice']> {
    this.save(id, true)
    this.asking.add(id)
    try {
      const r = await this.ctx.http.revokeDevice(id)
      this.save(id, false)
      return r
    } catch (e) {
      if (!unknownThere(e) && !refusedForGood(e)) {
        this.nextAt = this.ctx.clock.now() + REMOVAL_RETRY_MS
        this.ctx.log.warn('the relay was not told of a removed device; trying again', {
          device: id,
          error: (e as Error).message,
        })
        throw new RemovalOwedError()
      }
      this.save(id, false) // the command itself says what the relay answered
      throw e
    } finally {
      this.asking.delete(id)
    }
  }

  /** Called at every poll. */
  tick(): void {
    const { ctx } = this
    if (ctx.clock.now() < this.nextAt || ctx.devices.isCorrupt()) return
    const ids = this.ids().filter((id) => !this.asking.has(id))
    if (ids.length === 0) return
    this.nextAt = ctx.clock.now() + REMOVAL_RETRY_MS
    for (const id of ids) void this.again(id)
  }

  private async again(id: string): Promise<void> {
    const { ctx } = this
    this.asking.add(id)
    try {
      const said = await this.askAgain(id)
      if (!said) return
      await postSystemNotice(ctx, said, { throwIfUnsent: true })
      this.save(id, false) // after the line, so it is never let go in silence
    } catch (e) {
      ctx.log.warn('a remembered removal is not finished', { device: id, error: (e as Error).message })
    } finally {
      this.asking.delete(id)
    }
  }

  /** What to tell the owner once it is over, or undefined while the relay still does not take it. */
  private async askAgain(id: string): Promise<string | undefined> {
    const { ctx } = this
    const device = ctx.devices.get(id)
    const name = `"${device?.name ?? id}"`
    if (!device?.revoked_at)
      return `The removal of ${name} was not sent to the server: that device is no longer marked as removed on this computer.`
    if (!ctx.devices.list().some((d) => d.id !== id && d.pinned_at && !d.revoked_at))
      return `The removal of ${name} was not sent to the server: no other approved device is left, and it could lock you out.`
    try {
      const r = await ctx.http.revokeDevice(id)
      const passkey = r?.shared_passkey
        ? ' Its passkey still works, because another device of yours uses it too. To end the passkey, remove every device that uses it.'
        : ''
      return `${name} is now signed out on the server too.${passkey}`
    } catch (e) {
      if (unknownThere(e)) return `${name} has no access on the server: the server doesn't know that device.`
      if (refusedForGood(e))
        return `The server refused to remove ${name} (${(e as Error).message}), so it may still show that device your messages. Remove it in Settings, Account & devices.`
      throw e
    }
  }
}

/** This bridge's remembered removals. */
export const removalsOf = (ctx: BridgeContext): OwedRemovals => (ctx.removals ??= new OwedRemovals(ctx))
