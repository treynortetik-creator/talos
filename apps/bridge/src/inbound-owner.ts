// Who sent an owner frame, and what a frame that fails the check gets (inbound.ts delegates here, so that file stays within its size budget).
import { DeviceId, type ErrorCodeT, FRAME_SETS, verifyOwnerFrame } from '@talos-app/protocol'
import { defaultThreadRef } from './context.ts'
import { errorFrame } from './frames-out.ts'
import { MAX_FUTURE_MS } from './history-store.ts'
import type { Inbound } from './inbound.ts'
import { clockOffMessage, type Item, type OwnerCheck } from './inbound-shared.ts'
import { PAIR_FIRST } from './inbound-waiting.ts'
import { systemNotification } from './notify.ts'
import { notePhoneClock } from './phone-clock.ts'

const CONSUMABLE = FRAME_SETS.consumable
const EPHEMERAL_READ = FRAME_SETS.ephemeralRead
const OTHER_DURABLE = FRAME_SETS.deliveredOnly
export const MAX_AGE_MS = 8 * 24 * 3600_000
export const SIG_NOTICE_LIMIT = 5
export const SIG_NOTICE_WINDOW_MS = 10 * 60_000

export const ownerFrames = {
  /**
   * Pinned device, signature over the RAW JSON (never a zod-parsed copy), `ts` within now+2 min / now-8 days. The
   * duplicate-id check happened on receipt; `client_msg_id` replays are caught by the caller.
   */
  async verifyOwner(this: Inbound, it: Item, maxAgeMs = MAX_AGE_MS, devices = this.ctx.devices): Promise<OwnerCheck> {
    const { ctx } = this
    const rawDevice = it.raw.device_id
    const parsed = DeviceId.safeParse(rawDevice)
    if (!parsed.success) return { ok: false, reason: 'bad_device_id' }
    const deviceId = parsed.data
    // Revoked, but the write failed, so devices.json still pins it. A frame that came after that revoke is refused, whatever
    // its type. One that never passed through onFrame's item (a term, browser or read frame) has no flag, and pinnedKey
    // itself refuses a device whose revoke is unsaved. A frame flagged false came before the revoke and keeps its place.
    if (it.afterRevoke) return { ok: false, reason: 'device_revoked', deviceId }
    const jwk = it.afterRevoke === false ? devices.pinnedKeyOnDisk(deviceId) : devices.pinnedKey(deviceId)
    if (!jwk) {
      if (devices.isRevoked(deviceId) || devices.isRevokeUnsaved(deviceId))
        return { ok: false, reason: 'device_revoked', deviceId }
      // nobody can tell whether it is a revoked one, and pairing cannot help: refused like a revoked one, never "pair it"
      return { ok: false, reason: devices.isCorrupt() ? 'devices_unreadable' : 'device_not_pinned', deviceId }
    }
    if (!(await verifyOwnerFrame(it.raw, jwk))) return { ok: false, reason: 'bad_signature', deviceId }
    const ts = Date.parse(it.frame.ts)
    const now = ctx.clock.now()
    if (!Number.isFinite(ts) || ts > now + MAX_FUTURE_MS || ts < now - maxAgeMs)
      return { ok: false, reason: 'stale_ts', deviceId }
    notePhoneClock(ctx, deviceId, ts, it.receivedAt)
    return { ok: true, deviceId }
  },

  async ownerFailed(this: Inbound, it: Item, why: Extract<OwnerCheck, { ok: false }>): Promise<void> {
    const { ctx } = this
    // What the relay queues for the Mac says "pair this phone"; a live request (a read, a schedule, a view) keeps its one fixed answer
    const queued = CONSUMABLE.has(it.frame.type) || OTHER_DURABLE.has(it.frame.type)
    const unpaired = why.reason === 'device_not_pinned' && queued
    if (unpaired && why.deviceId && this.waitsForPair(it, why.deviceId)) return
    ctx.log.security('owner frame dropped', {
      type: it.frame.type,
      id: it.frame.id,
      reason: why.reason,
      device_id: why.deviceId,
    })
    // The signature held but `ts` is outside the window: a phone clock that is off (or a relay replaying an old frame,
    // refused all the same). Say so plainly, and raise no forged-signature alarm to the agent or the owner.
    // An ephemeral read that failed is answered and forgotten: nothing lands in seen_ids (a relay or a stolen session
    // could otherwise grow it by 30 junk frames a second for 8 days, each costing a signature check).
    // true when the refusal is settled (sent, or an ephemeral read forgotten); false when it was held back for the relay's replay
    const refuse = (code: ErrorCodeT, message: string): boolean => {
      if (!EPHEMERAL_READ.has(it.frame.type)) return this.tryReject(it, code, message)
      // nobody asked a warm for an answer, and an error the relay cannot route back would become a line in a thread
      if (it.frame.type !== 'thread.warm')
        ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), code, message, it.frame.id))
      this.inflight.delete(it.frame.id)
      return true
    }
    if (why.reason === 'stale_ts') {
      const stamp = Date.parse((it.raw.relay as { received_at?: string } | undefined)?.received_at ?? '')
      refuse('stale', clockOffMessage(Date.parse(it.frame.ts), ctx.clock.now(), stamp))
      return
    }
    // A refusal the socket could not carry is replayed by the relay and decided again then. The agent is told on that pass
    // only, so a replayed frame never makes a second notice.
    if (!(unpaired ? refuse('device_not_pinned', PAIR_FIRST()) : refuse('sig_invalid', 'signature check failed')))
      return
    const now = ctx.clock.now()
    this.sigNotices = this.sigNotices.filter((t) => now - t < SIG_NOTICE_WINDOW_MS)
    if (this.sigNotices.length >= SIG_NOTICE_LIMIT) return // a flood of forged frames must not flood the agent either
    this.sigNotices.push(now)
    const id = why.deviceId ?? 'unknown'
    await ctx.emit(
      systemNotification({
        thread: defaultThreadRef(ctx),
        text: `A message from device ${id} failed its signature check and was dropped.`,
        ts: new Date(now).toISOString(),
        id: it.frame.id,
      }),
    )
  },
}
