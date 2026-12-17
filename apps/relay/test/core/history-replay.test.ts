// A history request id is good once, whichever side answers it: the relay serves scroll-back by seq from its own buffer,
// and a captured request sent again (same id) must be refused there too, not only where the Mac answers.
import { composePermissionCard, MAX_FRAME_BYTES, newUlid } from '@talos-app/protocol'
import { mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HISTORY_SCAN_CAP } from '../../src/core/hub-history.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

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
    await sleep(200)
    expect(b.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'history.page')).toEqual([])
  })

  it('the refusal holds across the other read path too: a context request seen once is not forwarded again', async () => {
    const k = kit(relay)
    const a = await k.connectedApp()
    const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
    const req = await a.sign({
      ...mkFrame('history.request'),
      request_id: newUlid(),
      thread_id: 'general',
      around_id: `m_${newUlid()}`,
      limit: 20,
    })
    a.send(req)
    await bridge.expectFrame('history.request', (f) => f.id === req.id, { direction: 'in' })
    a.send(req)
    await a.expectFrame('error', (f) => f.ref === req.id && f.code === 'sig_invalid')
    await sleep(200)
    expect(bridge.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'history.request')).toHaveLength(1)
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

  it('an already-seen owner message in a short thread shows Seen on a fresh device', async () => {
    const k = kit(relay)
    const first = await k.connectedApp()
    const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
    const sent = await first.sendMessage('general', 'hello from me')
    const id = sent.client_msg_id as string
    await bridge.expectFrame('message', (f) => f.client_msg_id === id, { direction: 'in' })
    bridge.consume(id)
    bridge.send({ type: 'receipt', message_id: id, state: 'seen' })
    await first.expectFrame('receipt', (f) => f.message_id === id && f.state === 'seen')
    const fresh = await k.connectedApp()
    const req = await fresh.sign({
      ...mkFrame('history.request'),
      request_id: newUlid(),
      thread_id: 'general',
      limit: 50,
    })
    fresh.send(req)
    await bridge.expectFrame('history.request', (f) => f.id === req.id, { direction: 'in' })
    // the Mac's row: no receipt
    const row = {
      id,
      thread_id: 'general',
      seq: 1,
      author: 'owner',
      kind: 'text',
      text: 'hello from me',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date().toISOString(),
    }
    bridge.send({
      ...mkFrame('history.page'),
      request_id: req.request_id,
      thread_id: 'general',
      messages: [row],
      has_more: false,
    })
    const page = await fresh.expectFrame('history.page', (f) => f.request_id === req.request_id)
    expect(page.messages).toEqual([{ ...row, receipt: 'seen' }])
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

// The same cut at the cap for the other request kinds, and the scroll-back cursor.
describe('a Mac page the receipts push over the cap, by request kind', () => {
  let relay: TestRelay
  beforeEach(async () => {
    relay = await startTestRelay()
  })
  afterEach(async () => {
    await relay.stop()
  })

  const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x))
  const PAD = 12_000
  /** 20 seen owner messages, in the relay's store; `mac` builds the Mac's answer (rows filled to its own limit) and `ask` runs one request. */
  async function setup() {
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
    const row = (i: number) => ({
      id: ids[i],
      thread_id: 'general',
      seq: i + 1,
      author: 'owner',
      kind: 'text',
      text: 'x'.repeat(PAD),
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date().toISOString(),
    })
    /** The Mac's page for `idxs`, its first row padded so the frame is exactly at `limit`. */
    const frame = (req: Record<string, unknown>, idxs: number[], flags: Record<string, unknown>, limit: number) => {
      const head = { ...mkFrame('history.page'), request_id: req.request_id, thread_id: 'general', ...flags }
      const messages = idxs.map(row)
      const slack = limit - bytes({ ...head, messages })
      if (messages[0]) messages[0].text += 'x'.repeat(Math.max(0, slack))
      return { ...head, messages }
    }
    const fits = (req: Record<string, unknown>, idxs: number[], flags: Record<string, unknown>) =>
      bytes(frame(req, idxs, flags, 0)) <= MAX_FRAME_BYTES - 64
    const fresh = await k.connectedApp()
    const ask = async (fields: Record<string, unknown>, answer: (req: Record<string, unknown>) => unknown) => {
      const req = await fresh.sign({
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        limit: 50,
        ...fields,
      })
      fresh.send(req)
      await bridge.expectFrame('history.request', (f) => f.id === req.id, { direction: 'in' })
      bridge.send(answer(req) as Record<string, unknown>)
      const page = await fresh.expectFrame('history.page', (f) => f.request_id === req.request_id)
      expect(bytes(page)).toBeLessThanOrEqual(MAX_FRAME_BYTES)
      return page
    }
    return { ids, row, frame, fits, ask, bridge }
  }

  it('after_id: the page loses its newest rows and says has_newer, and every row arrives across the pages', async () => {
    const s = await setup()
    const got = new Set<string>([s.ids[0] as string])
    let after = s.ids[0] as string
    let sawDrop = false
    for (let guard = 0; guard < 30; guard++) {
      const page = await s.ask({ after_id: after }, (req) => {
        const from = s.ids.indexOf(after) + 1
        const rest = s.ids.map((_, i) => i).slice(from)
        let kept: number[] = []
        for (let n = 1; n <= rest.length; n++) {
          if (!s.fits(req, rest.slice(0, n), { has_more: false, has_newer: true })) break
          kept = rest.slice(0, n)
        }
        // at its own limit, the Mac's page has no room for the receipts the relay adds
        return s.frame(req, kept, { has_more: false, has_newer: kept.length < rest.length }, MAX_FRAME_BYTES - 64)
      })
      for (const m of page.messages) {
        expect(m.receipt).toBe('seen')
        got.add(m.id)
      }
      const last = page.messages[page.messages.length - 1]
      // the rows kept are the oldest ones, in order, starting right after the asked-for row
      expect(page.messages[0]?.id).toBe(s.ids[s.ids.indexOf(after) + 1])
      after = last?.id as string
      if (!page.has_newer) break
      sawDrop = true
    }
    expect(sawDrop).toBe(true)
    expect([...got].sort()).toEqual([...s.ids].sort())
  })

  it('around_id: the page drops the row farthest from the anchor, never the anchor, and every row arrives across the pages', async () => {
    const s = await setup()
    const anchorAt = 15 // near the newer end: the older rows are the farthest
    const anchor = s.ids[anchorAt] as string
    const got = new Set<string>()
    const page = await s.ask({ around_id: anchor }, (req) => {
      // the Mac's page: the anchor, grown outward older and newer in turn, filled to its own limit
      let lo = anchorAt
      let hi = anchorAt
      const flags = () => ({ anchor_id: anchor, has_more: lo > 0, has_newer: hi < 19 })
      const idxs = () => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
      for (let step = 0; ; step++) {
        const older = step % 2 === 0
        const i = older ? lo - 1 : hi + 1
        if (i < 0 || i > 19) {
          if (lo === 0 && hi === 19) break
          continue
        }
        const [l, h] = [lo, hi]
        if (older) lo = i
        else hi = i
        if (!s.fits(req, idxs(), flags())) {
          lo = l
          hi = h
          break
        }
      }
      return s.frame(req, idxs(), flags(), MAX_FRAME_BYTES - 64)
    })
    expect(page.messages.some((m) => m.id === anchor)).toBe(true)
    expect(page.messages.every((m) => m.receipt === 'seen')).toBe(true)
    expect(page.has_more).toBe(true) // the older rows are what went
    for (const m of page.messages) got.add(m.id)
    // older rows, by before_id from the oldest shown; newer rows, by after_id from the newest shown
    const older = async () => {
      let before = page.messages[0]?.id as string
      for (let guard = 0; guard < 30; guard++) {
        const p = await s.ask({ before_id: before }, (req) => {
          const below = s.ids.map((_, i) => i).slice(0, s.ids.indexOf(before))
          let kept: number[] = []
          for (let n = 1; n <= below.length; n++) {
            if (!s.fits(req, below.slice(below.length - n), { has_more: true, has_newer: false })) break
            kept = below.slice(below.length - n)
          }
          return s.frame(req, kept, { has_more: kept.length < below.length, has_newer: false }, MAX_FRAME_BYTES - 64)
        })
        for (const m of p.messages) got.add(m.id)
        if (!p.has_more || p.messages.length === 0) break
        before = p.messages[0]?.id as string
      }
    }
    await older()
    // nothing newer was dropped, so the anchor page already ends at the newest row
    expect(page.has_newer).toBeFalsy()
    expect([...got].sort()).toEqual([...s.ids].sort())
  })

  it('scroll-back: a page made mostly of card rows that the relay cuts keeps a row with a seq', async () => {
    const s = await setup()
    // one numbered row (seen), then card rows with no seq: the Mac's page is exactly at the cap, so the receipt takes it over
    const card = (n: number, pad: number) => ({
      id: `m_${newUlid()}`,
      thread_id: 'general',
      author: 'agent',
      kind: 'card',
      text: `card ${n} ${'c'.repeat(pad)}`,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date().toISOString(),
    })
    const cards = Array.from({ length: 19 }, (_, n) => card(n, 12_000))
    const page = await s.ask({}, (req) => {
      const head = { ...mkFrame('history.page'), request_id: req.request_id, thread_id: 'general', has_more: true }
      const messages = [s.row(0), ...cards]
      const slack = MAX_FRAME_BYTES - bytes({ ...head, messages })
      cards[18]!.text += 'c'.repeat(slack)
      return { ...head, messages }
    })
    expect(page.messages.some((m) => m.seq !== undefined)).toBe(true)
    expect(page.messages[0]?.id).toBe(s.ids[0])
    expect(page.messages[0]?.receipt).toBe('seen')
    expect(page.messages.length).toBeLessThan(20) // the relay did cut the page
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

  it('51 replies with a finished card between the 40th and 41st: scrolling back meets the card once, in order, the Mac away', async () => {
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
    let card: { id: string } | undefined
    for (let i = 1; i <= 51; i++) {
      bridge.reply('general', `r${i}`)
      if (i === 40) {
        await bridge.expectFrame('ack', (f) => f.seq === 40, { direction: 'in' })
        card = bridge.createCard({
          thread_id: 'general',
          title: 'Archive drafts',
          summary: 'Moves 12 drafts',
          body: 'Drafts',
        })
        await bridge.expectFrame('ack', (f) => f.seq === 41, { direction: 'in' })
        bridge.send({ type: 'card.update', card_id: card.id, state: 'done' })
      }
    }
    await waitFor(() => relay.runtime.store.getCard(card?.id ?? '')?.state === 'done', 5000, 'the card is finished')
    await bridge.close() // the Mac goes away: the relay answers from its own buffer
    const seen: Array<Record<string, any>> = []
    let beforeSeq: number | undefined
    for (let guard = 0; guard < 5; guard++) {
      const req = await app.sign({
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        limit: 50,
        ...(beforeSeq !== undefined ? { before_seq: beforeSeq } : {}),
      })
      app.send(req)
      const page = await app.expectFrame('history.page', (f) => f.request_id === req.request_id)
      const rows = page.messages as Array<Record<string, any>>
      seen.unshift(...rows)
      if (!page.has_more || rows.length === 0) break
      beforeSeq = Math.min(...rows.map((m) => m.seq))
    }
    expect(seen.filter((m) => m.card_id === card?.id)).toHaveLength(1)
    const order = seen.map((m) => (m.kind === 'card' ? 'card' : m.text))
    expect(order.indexOf('card')).toBe(order.indexOf('r40') + 1)
    expect(order[order.indexOf('card') + 1]).toBe('r41')
    // the id and card_id are what stop a second row when the Mac's own page for the same card comes later
    expect(seen.find((m) => m.kind === 'card')).toMatchObject({
      id: `m_${card?.id.slice(2)}`,
      card_id: card?.id,
      author: 'agent',
      text: 'Archive drafts\nMoves 12 drafts',
      thread_id: 'general',
    })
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
        const rows = page.messages as Array<Record<string, any>>
        if (page.has_more) expect(rows.length, 'an empty page that says there is more').toBeGreaterThan(0)
        seen.unshift(...rows.map((m) => m.text))
        if (!page.has_more) break
        beforeSeq = Math.min(...rows.map((m) => m.seq))
      }
      expect(seen).toEqual(['m1', 'm2', 'm3', 'm4'])
    },
    t(30_000),
  )

  it(
    'a short thread with many permission cards still reaches an online Mac, as before',
    async () => {
      const k = kit(relay)
      const app = await k.connectedApp()
      const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
      bridge.reply('general', 'm1')
      await bridge.expectFrame('ack', (f) => f.seq === 1, { direction: 'in' })
      permissionCards(bridge, 55)
      await waitFor(() => relay.runtime.store.maxSeq() >= 56, 8000, 'the cards are stored')
      const req = await app.sign({
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        limit: 50,
      })
      app.send(req)
      await bridge.expectFrame('history.request', (f) => f.id === req.id, { direction: 'in' })
    },
    t(30_000),
  )

  // A run of permission cards longer than the read cap, written straight to the buffer (no row of it is ever shown).
  const seedPermissionRun = (n: number) => {
    for (let i = 0; i < n; i++) {
      const card = composePermissionCard({
        request: {
          request_id: 'abcde',
          tool_name: 'Read',
          description: 'Read a file',
          input_preview: '/home/user/a.txt',
        },
        card_id: `c_${newUlid()}`,
        thread_id: 'general',
        now: Date.now(),
        client_version: '2.1.234',
      })
      relay.runtime.store.appendEvent({
        frame: { type: 'card.create', id: newUlid(), card },
        audience: 'app',
        threadId: 'general',
      })
    }
  }
  const readCount = () => {
    const store = relay.runtime.store
    const real = store.threadEvents.bind(store)
    const count = { n: 0 }
    store.threadEvents = (...args) => {
      const rows = real(...args)
      count.n += rows.length
      return rows
    }
    return count
  }

  it(
    'a run of permission cards longer than the read cap goes to an online Mac, after reading no more than the cap',
    async () => {
      const k = kit(relay)
      const app = await k.connectedApp()
      const bridge = await k.bridge({ autoReply: false, verifyOwner: false }).connect()
      seedPermissionRun(HISTORY_SCAN_CAP + 60)
      const count = readCount()
      const req = await app.sign({
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        limit: 50,
      })
      app.send(req)
      await bridge.expectFrame('history.request', (f) => f.id === req.id, { direction: 'in' })
      expect(count.n).toBeLessThanOrEqual(HISTORY_SCAN_CAP + 50)
    },
    t(60_000),
  )

  it(
    'with the Mac away the same request is answered within the cap, saying the Mac is away (never an empty page with has_more)',
    async () => {
      const k = kit(relay)
      const app = await k.connectedApp()
      seedPermissionRun(HISTORY_SCAN_CAP + 60)
      const count = readCount()
      const req = await app.sign({
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        limit: 50,
      })
      app.send(req)
      const page = await app.expectFrame('history.page', (f) => f.request_id === req.request_id)
      expect(page.has_more).toBe(false)
      expect(page.unavailable).toBe('mac_offline')
      expect(page.messages).toEqual([])
      expect(count.n).toBeLessThanOrEqual(HISTORY_SCAN_CAP + 50)
    },
    t(60_000),
  )
})
