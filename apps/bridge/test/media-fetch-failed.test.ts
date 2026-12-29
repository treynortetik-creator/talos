// media.failed leftover from D4: a signed media.fetch the Mac cannot serve ("not on this Mac", or the upload throws) used to
// be only a log line, so the app waited out its timeout (20 s + 2 s per MB). Now the Mac answers error{ref} for that frame id
// at once, with an existing ErrorCode. Real Bridge + FakeRelay + FakeApp, as in production; a served fetch stays silent.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId, RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness, waitFor } from './helpers.ts'
import { longTimeouts } from './schedules/harness.ts'

setDefaultTimeout(t(10_000))

longTimeouts()

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const errsFor = (x: Harness, id: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'error' && r.raw.ref === id)

async function evictedMedia(x: Harness) {
  const p = join(x.home, 'media', 'old.txt')
  writeFileSync(p, 'FILE-BYTES')
  await x.bridge.callTool('attach', { thread_id: 'general', path: p })
  const f = await x.relay.expectFrame('reply', (r) => r.message.kind === 'file', { direction: 'from_bridge' })
  const id = f.message.attachments[0]?.media_id as string
  x.relay.media.delete(id)
  return id
}

describe('a media.fetch the Mac cannot serve says so', () => {
  test('a file that is not on this Mac gets an error{ref} for that frame,', async () => {
    h = await startHarness()
    const req = await h.app.buildMediaFetch(newId('md')) // a well-formed id the Mac never stored
    h.relay.sendToBridge(req, { durable: false })
    await waitFor(() => errsFor(h as Harness, req.id).length === 1, 3000, 'the refusal')
  })

  test(
    'a relay with no room for the file (507): the owner reads why and what to do, not "your Mac could not"',
    async () => {
      h = await startHarness()
      const id = await evictedMedia(h)
      const http = h.bridge.ctx.http as unknown as { fetchFn: typeof fetch }
      const real = http.fetchFn
      http.fetchFn = (async (i: string, init?: RequestInit) =>
        init?.method === 'PUT' ? Response.json(RELAY_STORAGE_LOW, { status: 507 }) : real(i, init)) as typeof fetch
      const req = await h.app.buildMediaFetch(id)
      h.relay.sendToBridge(req, { durable: false })
      await waitFor(() => errsFor(h as Harness, req.id).length === 1, 3000, 'the refusal')
      expect(errsFor(h, req.id)[0]?.raw).toMatchObject({
        code: 'relay_storage_low', // the app picks its words by the code
        message: RELAY_STORAGE_LOW.message,
      })
    },
    t(60_000),
  )
})
