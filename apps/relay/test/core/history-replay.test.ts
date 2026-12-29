// A history request id is good once, whichever side answers it: the relay serves scroll-back by seq from its own buffer,
// and a captured request sent again (same id) must be refused there too, not only where the Mac answers.
import { composePermissionCard, MAX_FRAME_BYTES, newUlid } from '@talos-app/protocol'
import { mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { handled, kit } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

describe('history requests are single-use at the relay', () => {
  let relay: TestRelay
  beforeEach(async () => {
    relay = await startTestRelay()
  })
  afterEach(async () => {
    await relay.stop()
  })

  it('a seq-paged request answered from the buffer is refused the second time, with no page', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await k.connectedApp() // the replaying socket: same owner device, a new connection
    const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
    for (let i = 0; i < 3; i++) bridge.reply('general', `r${i}`)
    await bridge.expectFrame('ack', (f) => f.seq === 3, { direction: 'in' })
    const req = await a.sign({
      ...mkFrame('history.request'),
      request_id: newUlid(),
      thread_id: 'general',
      limit: 2,
    })
    a.send(req)
    await a.expectFrame('history.page', (f) => f.request_id === req.request_id)
    b.send(req)
    const refused = await b.expectFrame('error', (f) => f.ref === req.id)
    expect(refused.code).toBe('sig_invalid')
    await handled(b)
    expect(b.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'history.page')).toEqual([])
  })
})

// A short thread the relay cannot fill from its buffer is asked of the Mac, and the Mac's owner rows carry no receipt (it keeps
// none): the relay puts back the receipt it stores for each row, by message id, and leaves the rest of the row as it came.
describe("a page the Mac answers shows the relay's receipts", () => {
  let relay: TestRelay
  beforeEach(async () => {
    relay = await startTestRelay()
  })
  afterEach(async () => {
    await relay.stop()
  })
  it('a page the Mac cut to the cap is cut again after the receipts, and every row arrives across the pages', async () => {
    const k = kit(relay)
    const first = await k.connectedApp()
    const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
    const ids: string[] = []
    for (let i = 0; i < 20; i++) {
      const sent = await first.sendMessage('general', `row ${i}`)
      const id = sent.client_msg_id as string
      ids.push(id)
      await bridge.expectFrame('message', (f) => f.client_msg_id === id, { direction: 'in' })
      bridge.consume(id)
      bridge.send({ type: 'receipt', message_id: id, state: 'seen' })
      await first.expectFrame('receipt', (f) => f.message_id === id && f.state === 'seen')
    }
    const row = (i: number, pad: number) => ({
      id: ids[i],
      thread_id: 'general',
      seq: i + 1,
      author: 'owner',
      kind: 'text',
      text: 'x'.repeat(pad),
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date().toISOString(),
    })
    const pad = 12_000 // 20 rows of this are well over the cap, so the Mac's own cut leaves about 20 of them out of one page
    const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x))
    // the Mac's answer: the newest rows below the cursor that fit MAX_FRAME_BYTES - 64, exactly as its own cut does (no receipts)
    const macPage = (req: Record<string, unknown>) => {
      const head = { ...mkFrame('history.page'), request_id: req.request_id, thread_id: 'general' }
      const below = ids.map((_, i) => i).filter((i) => i + 1 < ((req.before_seq as number | undefined) ?? Infinity))
      let kept: number[] = []
      for (let n = 0; n <= below.length; n++) {
        const take = below.slice(below.length - n)
        if (bytes({ ...head, messages: take.map((i) => row(i, pad)), has_more: true }) > MAX_FRAME_BYTES - 64) break
        kept = take
      }
      const messages = kept.map((i) => row(i, pad))
      // fill the page to the Mac's own limit, so the receipts the relay adds are what takes it over the cap
      const slack = MAX_FRAME_BYTES - 64 - bytes({ ...head, messages, has_more: true })
      if (messages[0]) messages[0].text += 'x'.repeat(Math.max(0, slack))
      return { ...head, messages, has_more: kept.length < below.length }
    }
    const fresh = await k.connectedApp()
    const got = new Map<string, unknown>()
    let before: number | undefined
    for (let guard = 0; guard < 30; guard++) {
      const req = await fresh.sign({
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        limit: 50,
        ...(before ? { before_seq: before } : {}),
      })
      fresh.send(req)
      await bridge.expectFrame('history.request', (f) => f.id === req.id, { direction: 'in' })
      const mac = macPage(req)
      expect(bytes(mac)).toBeLessThanOrEqual(MAX_FRAME_BYTES) // what the Mac sends is within the cap ...
      bridge.send(mac)
      const page = await fresh.expectFrame('history.page', (f) => f.request_id === req.request_id)
      // ... and so is what the relay sends on, after the receipts
      expect(bytes(page)).toBeLessThanOrEqual(MAX_FRAME_BYTES)
      for (const m of page.messages) {
        expect(m.receipt).toBe('seen')
        got.set(m.id, m)
      }
      if (!page.has_more) break
      before = Math.min(...page.messages.map((m) => m.seq as number))
    }
    expect([...got.keys()].sort()).toEqual([...ids].sort())
  })
})

describe('relay-served scroll-back carries a completed card in its place', () => {
  let relay: TestRelay
  beforeEach(async () => {
    relay = await startTestRelay()
  })
  afterEach(async () => {
    await relay.stop()
  })

  const permissionCards = (bridge: { send(f: Record<string, unknown>): void }, n: number) => {
    for (let i = 0; i < n; i++)
      bridge.send({
        type: 'card.create',
        card: composePermissionCard({
          request: {
            request_id: `${'abcdefghijkmnopqrstuvwxyz'[i % 25]}${'abcdefghijkmnopqrstuvwxyz'[Math.floor(i / 25)]}aaa`,
            tool_name: 'Read',
            description: 'Read a file',
            input_preview: `/home/user/${i}.txt`,
          },
          card_id: `c_${newUlid()}`,
          thread_id: 'general',
          now: Date.now(),
          client_version: '2.1.234',
        }),
      })
  }

  it(
    '55 permission cards between messages: no page is empty while more remain, and every message arrives',
    async () => {
      const k = kit(relay)
      const app = await k.connectedApp()
      const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
      bridge.reply('general', 'm1')
      bridge.reply('general', 'm2')
      await bridge.expectFrame('ack', (f) => f.seq === 2, { direction: 'in' })
      permissionCards(bridge, 55)
      await waitFor(() => relay.runtime.store.maxSeq() >= 57, 8000, 'the cards are stored')
      bridge.reply('general', 'm3')
      bridge.reply('general', 'm4')
      await bridge.expectFrame('ack', (f) => f.seq === 59, { direction: 'in' })
      await bridge.close()
      const seen: string[] = []
      let beforeSeq: number | undefined
      for (let guard = 0; guard < 10; guard++) {
        const req = await app.sign({
          ...mkFrame('history.request'),
          request_id: newUlid(),
          thread_id: 'general',
          limit: 50,
          ...(beforeSeq !== undefined ? { before_seq: beforeSeq } : {}),
        })
        app.send(req)
        const page = await app.expectFrame('history.page', (f) => f.request_id === req.request_id)
        const rows = page.messages as Array<{ text: string; seq: number }>
        if (page.has_more) expect(rows.length, 'an empty page that says there is more').toBeGreaterThan(0)
        seen.unshift(...rows.map((m) => m.text))
        if (!page.has_more) break
        beforeSeq = Math.min(...rows.map((m) => m.seq))
      }
      expect(seen).toEqual(['m1', 'm2', 'm3', 'm4'])
    },
    t(30_000),
  )
})
