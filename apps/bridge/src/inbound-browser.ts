// The browser panel's frames from the relay (docs/PROTOCOL.md, "The browser stream"). A signed open, close or INPUT is checked
// like every owner frame, as the terminal's are (inbound-term.ts): the signature over the RAW JSON, a pinned and unrevoked
// device, and `ts` within two minutes (the phone's clock skew allowed). The id is then marked seen in the persistent store, so the
// same bytes never open a view or type twice, not even after a restart. The credit and a viewer-gone are unsigned: they can only
// slow or end a view. Handlers of the Inbound class (inbound.ts).
import { BROWSER_INPUT_MAX_AGE_MS, BROWSER_OPEN_MAX_AGE_MS, newUlid } from '@talos-app/protocol'
import { errorFrame } from './frames-out.ts'
import type { Inbound } from './inbound.ts'
import type { Item, Of } from './inbound-shared.ts'

type Signed = Of<'browser.open'> | Of<'browser.close'> | Of<'browser.input'>

/** An open the Mac cannot carry out is still answered, and whatever of it began is ended. */
function openFailed(inbound: Inbound, f: Of<'browser.open'>, e: unknown) {
  const { ctx } = inbound
  // never the exception's words: they could carry what was typed
  ctx.log.error('browser open failed', { id: f.id, error: (e as Error).name })
  ctx.browser?.viewerGone(f.view_id)
  ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), 'internal', 'The browser could not be opened.', f.id))
}

export const browserFrames = {
  onBrowserFrame(this: Inbound, it: Item) {
    const { ctx } = this
    const f = it.frame as Signed
    const id = f.id
    if (this.inflight.has(id)) return
    this.inflight.add(id)
    this.browserQueue = this.browserQueue
      .then(async () => {
        const owner = await this.verifyOwner(
          it,
          f.type === 'browser.input' ? BROWSER_INPUT_MAX_AGE_MS : BROWSER_OPEN_MAX_AGE_MS,
        )
        this.inflight.delete(id)
        if (!owner.ok) {
          // not awaited: the refusal goes out at once, and telling the agent of a forgery must not hold the frames behind it
          void this.ownerFailed(it, owner).catch((e) =>
            ctx.log.error('browser refusal failed', { id, error: (e as Error).name }),
          )
          return
        }
        // after the signature, so only a valid one learns whether an id was used; a failed one is never remembered
        if (this.refuseReplay(id, 'browser frame')) return
        // an input is dropped by its number in the view (view.ts), so it is not stored: up to 50 a second would be 50 writes
        if (f.type !== 'browser.input') ctx.store.markSeen(id, ctx.clock.now(), 'ok')
        const browser = ctx.browser
        if (!browser) {
          if (f.type === 'browser.open')
            ctx.transport.sendEphemeral({
              v: 1,
              id: newUlid(),
              ts: new Date(ctx.clock.now()).toISOString(),
              type: 'browser.closed',
              view_id: f.view_id,
              why: 'refused',
            })
          return
        }
        // an open is not awaited: starting a screencast must not hold the inputs and closes behind it
        if (f.type === 'browser.open') void browser.open(f, owner.deviceId).catch((e) => openFailed(this, f, e))
        else if (f.type === 'browser.input') browser.input(f, owner.deviceId)
        else browser.close(f.view_id, owner.deviceId)
      })
      .catch((e) => {
        this.inflight.delete(id)
        if (f.type === 'browser.open') return openFailed(this, f, e)
        // never the exception's words: they could carry what was typed
        ctx.log.error('browser frame handling failed', { type: f.type, id, error: (e as Error).name })
      })
  },
}
