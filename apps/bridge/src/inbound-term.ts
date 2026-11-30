// The terminal's frames from the relay (docs/PROTOCOL.md, "The terminal stream"). A signed open, resume, close or INPUT is checked
// like every owner frame: the signature over the RAW JSON, a pinned and unrevoked device, and `ts` within two minutes (the
// phone's clock skew allowed). The id is then marked seen in the persistent store, so the same bytes never open a view twice, not
// even after a restart. The credit and a viewer-gone are unsigned: they can only slow or end a view, never open or feed one.
// Handlers of the Inbound class (inbound.ts).
import { newUlid, TERM_INPUT_MAX_AGE_MS, TERM_OPEN_MAX_AGE_MS } from '@talos-app/protocol'
import { errorFrame } from './frames-out.ts'
import type { Inbound } from './inbound.ts'
import type { Item, Of } from './inbound-shared.ts'

type Signed = Of<'term.open'> | Of<'term.resume'> | Of<'term.close'> | Of<'term.input'> | Of<'term.resize'>

export const termFrames = {
  onTermFrame(this: Inbound, it: Item) {
    const { ctx } = this
    const f = it.frame as Signed
    const id = f.id
    if (this.inflight.has(id)) return
    this.inflight.add(id)
    this.termQueue = this.termQueue
      .then(async () => {
        const owner = await this.verifyOwner(it, f.type === 'term.input' ? TERM_INPUT_MAX_AGE_MS : TERM_OPEN_MAX_AGE_MS)
        this.inflight.delete(id)
        if (!owner.ok) {
          // a late input (valid signature, old `ts`) writes nothing; the owner's device is told where the Mac is
          if (f.type === 'term.input' && owner.reason === 'stale_ts' && owner.deviceId)
            ctx.term?.refusedInput(f.term_id, owner.deviceId)
          return this.ownerFailed(it, owner)
        }
        if (f.type === 'term.input') {
          // after the signature, so only a valid one learns whether an id was used; a duplicate writes nothing
          if (ctx.store.hasSeen(id)) {
            ctx.log.security('terminal input replayed; refused', { id })
            ctx.term?.refusedInput(f.term_id, owner.deviceId)
            return
          }
          ctx.store.markSeen(id, ctx.clock.now(), 'ok')
          // not awaited: the claim on `n` is made before its first await, in arrival order, and a slow write must not hold the queue
          // `it.raw` is the frame as it arrived: a shell hands it on to the Mac app, which checks the signature itself
          void ctx.term
            ?.input(f, owner.deviceId, it.raw)
            .catch((e) => ctx.log.error('terminal input failed', { id, error: (e as Error).name }))
          return
        }
        // after the signature, so only a valid one learns whether an id was used; a failed one is never remembered
        if (this.refuseReplay(id, 'terminal frame')) return
        ctx.store.markSeen(id, ctx.clock.now(), 'ok')
        const term = ctx.term
        if (!term) {
          if (f.type === 'term.open')
            ctx.transport.sendEphemeral({
              v: 1,
              id: newUlid(),
              ts: new Date(ctx.clock.now()).toISOString(),
              type: 'term.closed',
              term_id: f.term_id,
              why: 'unsupported',
            })
          return
        }
        if (f.type === 'term.open') await term.open(f, owner.deviceId, it.raw)
        else if (f.type === 'term.resume') term.resume(f.term_id, f.from, owner.deviceId)
        else if (f.type === 'term.resize') term.resize(f.term_id, f.cols, f.rows, owner.deviceId)
        else term.close(f.term_id, owner.deviceId)
      })
      .catch((e) => {
        this.inflight.delete(id)
        ctx.log.error('terminal frame handling failed', { type: f.type, id, error: (e as Error).message })
        // an open the Mac drops must still be answered, or the relay holds one of its few places until the socket closes; the
        // words are fixed (never the exception's)
        if (f.type === 'term.open') {
          // and whatever got as far as opening is ended here: the relay drops its side on this error without telling the Mac, so a
          // view left running would hold a place (and, typed, the "remote view attached" mark) until its idle timer
          ctx.term?.viewerGone(f.term_id, 'socket_closed')
          ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), 'internal', 'That terminal could not be opened.', id))
        }
      })
  },
}
