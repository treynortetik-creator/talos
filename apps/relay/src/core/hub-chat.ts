// Owner messages from an app.
// Handlers of the Hub class (hub.ts), which forwards to them. Dispatch and the first trust checks (session, pairing,
// schema) are in hub-app-conn.ts and hub-app-frames.ts; some handlers here run their own device, seen-id, step-up
// or card-state checks, so read both when auditing trust.
import {
  type FrameOf,
  MAX_MESSAGE_ATTACHMENTS,
  MESSAGE_FILES_FEATURE,
  ownerMessageFromFrame,
} from '@talos-app/protocol'
import type { AppConn, HubDeps } from './hub.ts'
import type { StoredFrame } from './store.ts'
import { mkFrame } from './util.ts'

/** What the chat handlers use of Hub, and nothing else. Hub builds it in its constructor. */
export type ChatCtx = {
  d: HubDeps
  bridgeHas(feature: string): boolean
  appError(a: AppConn, code: string, message: string, ref: string): void
  ownerDeviceOk(a: AppConn, deviceId: string, frameId: string): boolean
  acceptOwner(
    a: AppConn,
    frame: { id: string; type: string },
    raw: Record<string, unknown>,
    threadId: string | null,
    extraKeys?: string[],
    alsoWrite?: () => void,
  ): StoredFrame | null
  sendApp(a: AppConn, frame: Record<string, unknown>): void
  clearNeedsYou(threadId: string, since?: string): void
  fanOut(frame: Record<string, unknown>, onlyDeviceId?: string, except?: string): void
}

export const chatFrames = {
  /** The `message` frame: the signature-device check, the duplicate check, then stored and queued. The `case` of that name in Hub.onAppFrameBuiltin. */
  onOwnerMessage(this: ChatCtx, a: AppConn, frame: FrameOf<'message'>, raw: Record<string, unknown>) {
    const store = this.d.store
    if (!this.ownerDeviceOk(a, frame.device_id, frame.id)) return
    // The owner just sent something from this screen: someone is here, whatever the client sends about activity.
    a.activeAt = this.d.clock.now()
    const dup = store.seen(`of:${frame.id}`) ?? store.seen(`cm:${frame.client_msg_id}`)
    if (dup !== undefined) return this.sendApp(a, mkFrame(this.d.clock, 'ack', { ref: frame.id, seq: dup }))
    if (
      frame.attachments.length > MAX_MESSAGE_ATTACHMENTS &&
      (!a.messageFiles || !this.bridgeHas(MESSAGE_FILES_FEATURE))
    )
      return this.appError(a, 'bad_frame', 'Only 10 files fit in one message until you update.', frame.id)
    const stamped = this.acceptOwner(a, frame, raw, frame.thread_id, [`cm:${frame.client_msg_id}`])
    if (!stamped) return
    const message = ownerMessageFromFrame(frame, { seq: stamped.relay.seq, created_at: stamped.relay.received_at })
    this.fanOut(mkFrame(this.d.clock, 'message.stored', { client_msg_id: frame.client_msg_id, message }))
    this.clearNeedsYou(frame.thread_id)
    return
  },
}
