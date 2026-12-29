// Scroll-back served by the Mac. The app pages with one cursor, the lowest seq it holds; the store orders by arrival
// (`ord`), which is not seq order (an agent reply is written before the relay numbers it) and includes rows that never
// get a seq (card rows). Whatever the mix, walking the pages must show every row exactly once.
// Moving to another server, which numbers from 1 again, must put the old server's messages below the new one's, in order,
// and a server that did not change must keep its numbers.
import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import { historyRelay } from '../src/history-move.ts'
import { HistoryStore } from '../src/history-store.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

const homes: string[] = []
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true })
})

function freshStore(): HistoryStore {
  const home = tempHome()
  homes.push(home)
  return new HistoryStore(join(home, 'history.sqlite'))
}

let n = 0
/** One row, stored now (so `ord` is the call order). `seq` undefined is a row the relay never numbers, like a card row. */
function add(store: HistoryStore, name: string, seq?: number, more: Partial<MessageT> = {}) {
  const id = `m_${String(++n).padStart(26, '0')}`
  store.addMessage({
    id,
    thread_id: 'general',
    author: 'agent',
    kind: seq === undefined ? 'card' : 'text',
    text: name,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date(Date.UTC(2026, 9, 1) + n * 1000).toISOString(),
    ...(seq !== undefined ? { seq } : {}),
    ...more,
  } as MessageT)
  return id
}

/** Pages the way the app does (Timeline.tsx): first with no cursor, then before the lowest seq it holds, until no more. */
function walk(store: HistoryStore, limit: number, startBefore?: number) {
  const pages: string[][] = []
  const held: MessageT[] = []
  let before = startBefore
  for (let i = 0; i < 500; i++) {
    const page = store.page({
      thread_id: 'general',
      limit,
      timeline: true,
      ...(before !== undefined ? { beforeSeq: before } : {}),
    })
    pages.push(page.messages.map((m) => `${m.text}#${m.seq ?? '-'}`))
    held.push(...page.messages)
    if (!page.hasMore) return { pages, texts: held.map((m) => m.text as string) }
    const lowest = held.reduce<number | undefined>(
      (lo, m) => (m.seq === undefined ? lo : lo === undefined ? m.seq : Math.min(lo, m.seq)),
      before,
    )
    if (lowest === before) throw new Error(`no progress at before_seq ${before}: ${JSON.stringify(pages.at(-1))}`)
    before = lowest
  }
  throw new Error('paging did not end')
}

describe('scroll-back from the Mac', () => {
  test('any mix of arrival order, numbering and un-numbered rows: every row once, at every page size', () => {
    // a small fixed generator, so a failure names its case
    let state = 42
    const rnd = (k: number) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff
      return state % k
    }
    for (let round = 0; round < 40; round++) {
      const store = freshStore()
      const total = 5 + rnd(60)
      const seqs = Array.from({ length: total }, (_, i) => i + 1)
      // local disorder: swap neighbours now and then, as a reply and a message crossing do
      for (let i = 0; i + 1 < seqs.length; i++)
        if (rnd(4) === 0) [seqs[i], seqs[i + 1]] = [seqs[i + 1] as number, seqs[i] as number]
      const want: string[] = []
      seqs.forEach((seq, i) => {
        const none = rnd(5) === 0
        add(store, `row${i}`, none ? undefined : seq)
        want.push(`row${i}`)
        // sometimes a run of un-numbered rows, longer than a small page
        if (rnd(12) === 0)
          for (let k = 0; k < 4; k++) {
            add(store, `row${i}x${k}`)
            want.push(`row${i}x${k}`)
          }
      })
      add(store, 'other thread', 9999, { thread_id: 'inbox' })
      for (const limit of [1, 2, 3, 7, 50]) {
        const { texts } = walk(store, limit)
        expect({ round, limit, rows: [...texts].sort() }).toEqual({ round, limit, rows: [...want].sort() })
      }
      store.close()
    }
  })

  /** Pages over real history.request frames the way the app does, and returns every text it was shown. */
  async function walkOverTheWire(hh: Harness, limit: number) {
    const seen: string[] = []
    let before: number | undefined
    for (let i = 0; i < 40; i++) {
      const request_id = `wire${i}`
      await hh.app.sendHistoryRequest('general', { request_id, limit, ...(before ? { before_seq: before } : {}) })
      const page = await hh.relay.expectFrame('history.page', (f) => f.request_id === request_id, {
        answerTo: request_id,
        direction: 'from_bridge',
      })
      seen.push(...page.messages.map((m) => String(m.text)))
      if (!page.has_more) return seen
      const lowest = Math.min(...page.messages.flatMap((m) => (m.seq === undefined ? [] : [m.seq])), before ?? Infinity)
      if (lowest === before || lowest === Infinity) throw new Error(`the cursor is stuck at before_seq ${before}`)
      before = lowest
    }
    throw new Error('paging did not end')
  }

  test('a run of card rows too big for one frame does not wall off what is older: its numbered row always rides in the page', async () => {
    h = await startHarness()
    const store = h.bridge.ctx.store
    for (let i = 1; i <= 40; i++) add(store, `older ${i}`, i)
    add(store, 'anchor', 41)
    for (let i = 0; i < 600; i++) add(store, `card ${i} ${'card '.repeat(100)}`)
    add(store, 'top', 42)
    const seen = await walkOverTheWire(h, 50)
    for (let i = 1; i <= 40; i++) expect(seen).toContain(`older ${i}`)
    expect(seen).toContain('anchor')
    expect(seen).toContain('top')
    // the newest cards of the run are the ones shown; the frame cap decides how many
    expect(seen.some((t) => t.startsWith('card 599 '))).toBe(true)
    expect(new Set(seen).size).toBe(seen.length)
  })
})

/** Turns in the order they came: the owner's message numbered `at`, the answer one above. */
const turns = (store: HistoryStore, era: string, numbers: number[]) =>
  numbers.flatMap((at, i) => {
    add(store, `${era} ask ${i}`, at, { author: 'owner' })
    add(store, `${era} answer ${i}`, at + 1)
    return [`${era} ask ${i}`, `${era} answer ${i}`]
  })

/** A bridge that just started on `store` with the server at `name`; `id` null: its descriptor gets no answer. */
function bridge(store: HistoryStore, name: string, id: string | null = name) {
  const answer = id === null ? { kind: 'unavailable' } : { kind: 'found', descriptor: { relay_id: id } }
  const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }
  return historyRelay(store, `https://${name}.example`, async () => answer as never, log as never)
}
const ready = (store: HistoryStore, name: string, serverSeq: number, id: string | null = name) =>
  bridge(store, name, id).onReady(serverSeq)

/** Every row the app gets scrolling back, oldest first. */
const pages = (store: HistoryStore, limit: number) =>
  walk(store, limit)
    .pages.reverse()
    .flat()
    .map((t) => t.split('#')[0])
const seqs = (store: HistoryStore) => store.db.query('SELECT seq FROM messages ORDER BY ord').all()

test('there and back again, and a late ack: nothing lost or doubled, and a number once given stays', async () => {
  const store = freshStore()
  await ready(store, 'one', 0)
  add(store, 'card before any')
  turns(store, 'a', [41])
  add(store, 'card a')
  const late = add(store, 'sent just before', undefined, { kind: 'text' })
  store.outboxAdd('f1', 'reply', JSON.stringify({ message: { id: late } }), 1)
  const all = ['card before any', 'a ask 0', 'a answer 0', 'card a', 'sent just before']
  await ready(store, 'two', 0)
  store.setSeq(late, 1) // the second server acks the waiting reply: its number, once
  expect(store.getMessage(late)?.seq).toBe(1)
  all.push(...turns(store, 'b', [2]))
  const moved = seqs(store).slice(0, 3)
  await ready(store, 'one', 900) // it has more numbers than the history: only its id says it is another server
  expect(pages(store, 2)).toEqual(all)
  expect(seqs(store).slice(0, 3)).toEqual(moved)
  // a late ack or a stale copy of a moved row cannot take an old number back
  store.setSeq(late, 1)
  store.addMessage({ ...(store.getMessage(late) as MessageT), seq: 1 })
  expect(store.getMessage(late)?.seq).toBeLessThan(0)
  await ready(store, 'three', 5000, null) // no answer the first time
  all.push(...turns(store, 'c', [5001]))
  await ready(store, 'three', 5002)
  expect(pages(store, 2)).toEqual(all)
})

test('a change cut short leaves the history as it was, and the next connection completes it', async () => {
  const store = freshStore()
  await ready(store, 'one', 0)
  // a3 was numbered after the message that arrived behind it
  for (const [i, seq] of [11, 12, 14, 13, 15].entries()) add(store, `a${i + 1}`, seq)
  const unmoved = seqs(store)
  store.db.exec("CREATE TRIGGER cut BEFORE UPDATE ON messages WHEN old.seq = 14 BEGIN SELECT RAISE(ABORT, 'x'); END")
  await ready(store, 'two', 0)
  expect(seqs(store)).toEqual(unmoved)
  store.db.exec('DROP TRIGGER cut')
  await ready(store, 'two', 0)
  expect(pages(store, 4)).toEqual(['a1', 'a2', 'a4', 'a3', 'a5'])
})
