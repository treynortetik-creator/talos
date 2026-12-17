// The socket BrowserClient: signed open, close and input (never queued, never retried), and the unsigned credit. The Mac's answers
// arrive as frames on `client.onFrame`; this only sends, and waits for the answer to an open.
import { newUlid, signOwnerFrame } from '@talos-app/protocol'
import type { BrowserEv } from '../features/browser/types.ts'
import type { BrowserClient } from './browserClient.ts'
import { NoAnswerError, NotSentError, TalosClientError } from './client.ts'
import { APP_REQUEST_SETTLE_MS } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import { sendSigned } from './socketSigned.ts'

/** How long an open may wait for the Mac's first word before the page says it did not answer. */
export const BROWSER_OPEN_WAIT_MS = 20_000

export function createSocketBrowser(c: SocketCtx): BrowserClient {
  const none = () => () => {}
  return {
    async open({ viewId, maxW, maxH, install }) {
      let answeredIn = false
      await sendSigned(
        c,
        { type: 'browser.open', view_id: viewId, max_w: maxW, max_h: maxH, ...(install ? { install: true } : {}) },
        (done) => {
          const answer = (f: { view_id: string }) => {
            if (f.view_id !== viewId) return
            answeredIn = true
            done()
          }
          const offs = [
            c.client.onFrame('browser.frame', answer),
            c.client.onFrame('browser.tabs', answer),
            c.client.onFrame('browser.install', answer),
            c.client.onFrame('browser.closed', answer),
          ]
          return () => {
            for (const o of offs) o()
          }
        },
        BROWSER_OPEN_WAIT_MS,
      )
      if (!answeredIn) throw new TalosClientError('mac_offline', 'Your Mac did not answer.')
    },
    close: (viewId) => sendSigned(c, { type: 'browser.close', view_id: viewId }, none, APP_REQUEST_SETTLE_MS),
    ack(viewId, upto) {
      c.send({ type: 'browser.ack', view_id: viewId, upto })
    },
    async input(viewId, n, ev: BrowserEv, hooks) {
      if (!c.canSend()) throw new NotSentError('mac_offline', "You're offline.")
      const k = await c.ensureKey()
      if (!c.store.getState().devicePinned)
        throw new NotSentError('device_not_pinned', 'Waiting for your Mac to confirm this device.')
      const id = newUlid()
      const signed = await signOwnerFrame(
        { v: 1, id, ts: c.signedTs(), type: 'browser.input', view_id: viewId, n, ev, device_id: k.deviceId },
        k.privateKey,
      )
      // The socket may have gone while this was being signed: nothing may be sent into it, and it is never sent later.
      if (!c.canSend()) throw new NotSentError('mac_offline', "You're offline.")
      if (hooks.cancelled?.()) return
      // An `error{ref}` for this frame lands here, so the entry stays after the send: nothing answers a frame that was taken, and
      // it is forgotten after APP_REQUEST_SETTLE_MS. A socket that closed, or no answer in time, is NOT a refusal.
      const forget = () => {
        clearTimeout(timer)
        c.pending.delete(id)
      }
      const timer = setTimeout(forget, APP_REQUEST_SETTLE_MS)
      c.pending.set(id, {
        resolve: () => {},
        reject: (e) => {
          forget()
          if (e instanceof NoAnswerError || !(e instanceof TalosClientError)) return
          hooks.refused(e.code, n)
        },
        timer,
      })
      try {
        c.ws?.send(JSON.stringify(signed))
      } catch {
        forget()
        throw new NotSentError('mac_offline', "You're offline.")
      }
    },
  }
}
