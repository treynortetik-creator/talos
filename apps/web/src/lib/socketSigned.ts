// Sends one owner-signed frame and waits for what answers it (shared by the terminal and the browser view). The frame is signed
// as this device, put on the socket once, never queued and never retried; the relay's `error{ref}` for it rejects the wait.
import { newUlid, signOwnerFrame } from '@talos-app/protocol'
import { NotSentError } from './client.ts'
import type { SocketCtx } from './socket-ctx.ts'

/** Signs `frame` as the device and puts it on the socket; the relay's `error{ref}` for it rejects `answered`. */
export async function sendSigned(
  c: SocketCtx,
  frame: Record<string, unknown>,
  answered: (done: () => void) => () => void,
  waitMs: number,
) {
  if (!c.canSend()) throw new NotSentError('mac_offline', "You're offline.")
  const k = await c.ensureKey()
  if (!c.store.getState().devicePinned)
    throw new NotSentError('device_not_pinned', 'Waiting for your Mac to confirm this device.')
  const id = newUlid()
  const signed = await signOwnerFrame({ v: 1, id, ts: c.signedTs(), ...frame, device_id: k.deviceId }, k.privateKey)
  // The socket may have gone while this was being signed: nothing may be sent into it.
  if (!c.canSend()) throw new NotSentError('mac_offline', "You're offline.")
  await new Promise<void>((resolve, reject) => {
    let off: () => void = () => {}
    const finish = () => {
      clearTimeout(timer)
      off()
      c.pending.delete(id)
      resolve()
    }
    const timer = setTimeout(finish, waitMs)
    off = answered(finish)
    // an `error{ref}` for this frame lands on the pending map (the `error` case of the dispatch)
    c.pending.set(id, {
      resolve: () => {},
      reject: (e) => {
        clearTimeout(timer)
        off()
        reject(e)
      },
      timer,
    })
    try {
      c.ws?.send(JSON.stringify(signed))
    } catch {
      clearTimeout(timer)
      off()
      c.pending.delete(id)
      reject(new NotSentError('mac_offline', "You're offline."))
    }
  })
}
