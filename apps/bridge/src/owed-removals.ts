// A device removed on this computer while the server could not be asked (#1709). This computer refuses the device at once, but the relay
// still serves it until it is told. The removal is remembered in the bridge's own store, by the device's id, and the relay is asked again
// about once a minute until it answers. Only a removal that has passed the rules of `devices_revoke` (cli-ops.ts) gets here. It is never
// let go without a line to the owner. A phone paired again has a new key and so a new id: an old removal cannot reach it.
// A server put back to an earlier backup has forgotten the removals made since, so `tellAll` names every one again (#2222).
import { DeviceId } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { postSystemNotice } from './context.ts'
import type { Logger } from './log.ts'
import { RelayClient, type RelayClientOptions } from './relay-client.ts'
import { RelayHttp, RelayHttpError } from './relay-http.ts'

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
  private round: Promise<void> | undefined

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

  /**
   * Tells the relay of every device removed on this computer, taken before or not: it may have been put back to a backup that still lets
   * one in. Runs before every dial (`revoke` then signs with that dial's key) and before a write over HTTP (`beforeWrite`).
   * Throws unless the relay took them all, and then nothing may be sent to it.
   */
  async tellAll(revoke = (id: string) => this.ctx.http.revokeDevice(id)): Promise<void> {
    const { ctx } = this
    const devices = ctx.devices.list()
    const oneLeft = devices.some((d) => d.pinned_at && !d.revoked_at)
    const owed = this.ids()
    // an owed one with no approved device left is held back, as in `askAgain`
    const gone = devices.filter(
      (d) => d.revoked_at && DeviceId.safeParse(d.id).success && (oneLeft || !owed.includes(d.id)),
    )
    for (let i = 0; i < gone.length; i += 4)
      await Promise.all(
        gone.slice(i, i + 4).map((d) =>
          revoke(d.id).catch((e) => {
            if (!unknownThere(e)) throw e
          }),
        ),
      )
  }

  /** `tellAll` for a write over HTTP: writes that come at the same time share one round. */
  async beforeWrite(client: { connected: boolean; silentForMs: number } | undefined): Promise<void> {
    // A socket heard from just now was dialled after the relay had every removal (`clientAfterRemovals`). One that has gone quiet may
    // be dead, with the relay behind it put back since the dial.
    if (client?.connected && client.silentForMs < 10_000) return
    this.round ??= this.tellAll().finally(() => {
      this.round = undefined
    })
    await this.round.catch((e) => {
      // never the relay's own error: the caller would read its status as the answer to what it wanted to send
      throw new Error(
        `Not sent: the server hasn't confirmed yet that your removed devices are signed out (${(e as Error).message}).`,
      )
    })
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

/** The relay's HTTP API for a bridge: every write waits until the relay has the removals. `now` is read at each write. */
export const httpAfterRemovals = (
  url: string,
  getKey: ConstructorParameters<typeof RelayHttp>[1],
  fetchFn: ConstructorParameters<typeof RelayHttp>[2],
  log: Logger,
  now: () => [BridgeContext, RelayClient | undefined],
): RelayHttp =>
  new RelayHttp(
    url,
    getKey,
    fetchFn,
    undefined,
    (m, f) => log.warn(m, f),
    () => {
      const [ctx, client] = now()
      return removalsOf(ctx).beforeWrite(client)
    },
  )

/** The live connection: before each dial the relay is told of every removal, signed with that dial's key. */
export const clientAfterRemovals = (ctx: BridgeContext, http: RelayHttp, o: RelayClientOptions): RelayClient =>
  new RelayClient({ ...o, beforeDial: (key) => removalsOf(ctx).tellAll((id) => http.revokeDevice(id, key)) })
