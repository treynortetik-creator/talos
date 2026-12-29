import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { newId, newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, startHarness, waitFor } from './helpers.ts'

// the harness start and the waits for the answers add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
const extra: Array<() => void> = []
afterEach(async () => {
  for (const x of extra.splice(0)) x()
  await h?.stop()
  h = undefined
})

const F0 = { thread_ids: [], from: 'any', has_file: null, after: null, before: null }
const answerFor = (id: string) =>
  (h as Harness).relay.frames.find((r) => r.direction === 'from_bridge' && r.raw.type === 'error' && r.raw.ref === id)
    ?.raw as { code: string; message: string } | undefined
const pages = (rid: string) =>
  (h as Harness).relay.frames.filter(
    (r) => r.direction === 'from_bridge' && r.raw.type === 'history.page' && r.raw.request_id === rid,
  )

function seed(n = 3) {
  for (let i = 0; i < n; i++)
    h?.bridge.ctx.store.addMessage({
      id: newId('m'),
      thread_id: 'general',
      author: 'owner',
      kind: 'text',
      text: `seeded ${i}`,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(Date.now() - (n - i) * 1000).toISOString(),
    })
}

/** A search.query the app really signed, then given the frame id `id` and a broken osig (no key needed for the probe). */
async function forgedRead(type: 'search.query' | 'memory.tree', id: string) {
  const fields =
    type === 'search.query'
      ? { request_id: newUlid(), q: 'x', filters: F0, sort: 'relevance', cursor: null, limit: 5 }
      : { request_id: newUlid(), root_id: null, path: '', cursor: null }
  const signed = (await h?.app.sign({ ...mkFrame(type), ...fields })) as Record<string, unknown> & { osig: string }
  const osig = signed.osig
  return { ...signed, id, osig: (osig[0] === 'A' ? 'B' : 'A') + osig.slice(1) }
}

test(
  'forged search and memory requests cannot reveal whether an id was seen',
  async () => {
    h = await startHarness()
    const msg = await h.app.sendMessage('general', 'hello')
    await h.waitNotes(1)
    await waitFor(
      () => h?.bridge.ctx.store.hasSeen(msg.id as string) === true,
      t(4000),
      'the message to be recorded as seen',
    )
    for (const type of ['search.query', 'memory.tree'] as const) {
      const seen = await forgedRead(type, msg.id)
      const fresh = await forgedRead(type, newUlid())
      h.app.sendRaw(JSON.stringify(seen))
      h.app.sendRaw(JSON.stringify(fresh))
      await waitFor(() => answerFor(fresh.id) !== undefined, 4000, `an answer to the forged ${type}`)
      expect(answerFor(fresh.id)?.code).toBe('sig_invalid')
      // one fixed answer whatever the Mac has seen: the seen id must get the same error, not silence
      expect(answerFor(seen.id)?.code).toBe('sig_invalid')
    }
  },
  HARNESS_START_MS + t(30_000),
)

test(
  'with the read queue busy, reads delivered after device.revoked (and still-queued ones) are refused',
  async () => {
    h = await startHarness()
    seed()
    const queued = await Promise.all(Array.from({ length: 25 }, () => h?.app.buildHistoryRequest('general')))
    for (const q of queued) h.app.sendRaw(JSON.stringify(q))
    h.relay.sendToBridge(mkFrame('device.revoked', { device_id: h.app.device.deviceId }))
    const after = await h.app.buildHistoryRequest('general')
    h.app.sendRaw(JSON.stringify(after))
    await waitFor(() => answerFor(after.id) !== undefined, 10_000, 'the read after the revoke refused')
    expect(pages(after.request_id as string)).toHaveLength(0)
    expect(answerFor(after.id)?.code).toBe('sig_invalid')
    // at most the read whose ECDSA verify was already running when the revoke landed (delivered BEFORE it) is served
    const served = queued.filter((q) => pages(q?.request_id as string).length > 0).length
    expect(served).toBeLessThanOrEqual(1)
  },
  HARNESS_START_MS + t(30_000),
)
