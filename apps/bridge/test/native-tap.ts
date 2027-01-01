// An Approve tapped on a lock-screen notification, signed with real phone keys, put on the wire to the bridge.
import {
  type CardT,
  cardNotice,
  createPhoneKeys,
  newUlid,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import type { Harness } from './helpers.ts'

/** Returns the frame's id, for the bridge's answer to it. */
export async function notificationApprove(h: Harness, card: CardT): Promise<string> {
  const dev = h.app.device
  const keys = await createPhoneKeys()
  const grant = await signNativeGrant({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    encPub: keys.encPub,
    actPub: keys.actPub,
    nowMs: Date.now(),
  })
  const id = newUlid()
  const now = Date.now()
  const frame = await signNativeAct({
    deviceId: dev.deviceId,
    id,
    ts: new Date(now).toISOString(),
    grant,
    body: {
      a: 'approve',
      shown_v: '3',
      card_id: card.id,
      payload_hash: card.payload_hash,
      shown: shownHash(cardNotice(card).text, 'General'),
    },
    actPrivateKey: keys.act.privateKey,
  })
  h.relay.sendToBridge({ ...frame, relay: { seq: 1, received_at: new Date(now).toISOString() } }, { durable: true })
  return id
}
