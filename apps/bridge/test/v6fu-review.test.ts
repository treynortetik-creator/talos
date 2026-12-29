import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDeviceKey, newId, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const errsFor = (x: Harness, id: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'error' && r.raw.ref === id)

/** An attachment the Mac knows (so media.fetch can re-upload it), removed from the relay's blob store. */
async function evictedMedia(x: Harness, bytes: string) {
  const p = join(x.home, 'media', 'old.txt')
  writeFileSync(p, bytes)
  await x.bridge.callTool('attach', { thread_id: 'general', path: p })
  const f = await x.relay.expectFrame('reply', (r) => r.message.kind === 'file', { direction: 'from_bridge' })
  const id = f.message.attachments[0]?.media_id as string
  x.relay.media.delete(id)
  return id
}

describe('media.fetch is a signed read (finding 1)', () => {
  test(
    'a signature over another media id, or from an unpinned key, uploads nothing',
    async () => {
      h = await startHarness()
      const id = await evictedMedia(h, 'SECRET-FILE-BYTES')
      // signed for one id, the relay swaps in the one it wants
      const good = await h.app.buildMediaFetch(newId('md'))
      const swapped = { ...good, media_id: id }
      // a valid signature by a device the Mac never pinned
      const stranger = await createDeviceKey()
      const unpinned = await signOwnerFrame(
        {
          v: 1,
          id: newUlid(),
          ts: new Date().toISOString(),
          type: 'media.fetch',
          media_id: id,
          device_id: stranger.deviceId,
        },
        stranger.privateKey,
      )
      for (const f of [swapped, unpinned]) h.relay.sendToBridge(f, { durable: false })
      await waitFor(
        () => errsFor(h as Harness, swapped.id).length + errsFor(h as Harness, unpinned.id).length === 2,
        3000,
      )
      expect(h.relay.media.has(id)).toBe(false)
      for (const f of [swapped, unpinned]) expect(errsFor(h, f.id).map((r) => r.raw.code)).toEqual(['sig_invalid'])
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a signed fetch re-uploads once; the same bytes again are refused and upload nothing',
    async () => {
      h = await startHarness()
      const id = await evictedMedia(h, 'SECRET-FILE-BYTES')
      const req = await h.app.buildMediaFetch(id)
      h.relay.sendToBridge(req, { durable: false })
      await waitFor(() => (h as Harness).relay.media.has(id), 3000, 're-upload')
      expect(new TextDecoder().decode(h.relay.media.get(id)?.bytes)).toBe('SECRET-FILE-BYTES')
      h.relay.media.delete(id)
      h.relay.sendToBridge(req, { durable: false })
      await waitFor(() => errsFor(h as Harness, req.id).length === 1, 3000, 'the replay refusal')
      expect(h.relay.media.has(id)).toBe(false)
    },
    HARNESS_START_MS + t(35_000),
  )
})

describe('an unparseable history.request is not a seen-id oracle (finding 7)', () => {
  test(
    'a seen id and an unseen id get the same single answer',
    async () => {
      h = await startHarness()
      const used = await h.app.buildHistoryRequest('general', { limit: 5 })
      h.relay.sendToBridge(used, { durable: false })
      await h.relay.expectFrame('history.page', (f) => f.request_id === used.request_id, {
        answerTo: used,
        direction: 'from_bridge',
      })
      const junk = (id: string, extra: Record<string, unknown> = {}) => ({
        v: 1,
        id,
        ts: new Date().toISOString(),
        type: 'history.request',
        request_id: newUlid(),
        thread_id: 'general',
        limit: 9999, // refused by the schema
        ...extra,
      })
      const fresh = newUlid()
      h.relay.sendToBridge(junk(used.id), { durable: false })
      h.relay.sendToBridge(junk(fresh), { durable: false })
      await waitFor(() => errsFor(h as Harness, used.id).length >= 1 && errsFor(h as Harness, fresh).length >= 1, 3000)
      const a = errsFor(h, used.id).map((r) => r.raw)
      const b = errsFor(h, fresh).map((r) => r.raw)
      expect(a.length).toBe(1)
      expect(b.length).toBe(1)
      expect(a[0]?.code).toBe(b[0]?.code)
      expect(a[0]?.message).toBe(b[0]?.message)
    },
    HARNESS_START_MS + t(30_000),
  )
})
