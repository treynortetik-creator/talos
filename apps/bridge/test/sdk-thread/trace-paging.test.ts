import { describe, expect, it } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WorkerEntry } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { livePath, readLive, TraceStore, tracePath } from '../../src/sdk-thread/trace.ts'
import { threadTraceService } from '../../src/sdk-thread/trace-service.ts'
import { testTempDir } from '../temp-dirs.ts'

function setup(n = 0) {
  const home = realpathSync(testTempDir('talos-trace-page-'))
  const clock = fakeClock()
  const store = new TraceStore({ home, now: () => clock.now(), clock, flushMs: 50 })
  for (let i = 1; i <= n; i++)
    store.append('main', { type: 'assistant', message: { content: [{ type: 'text', text: `m${i}` }] } })
  return { home, clock, store }
}
const texts = (p: { events: readonly object[] }) => p.events.map((e) => (e as { text?: unknown }).text)

describe('paging by seq', () => {
  it('before_seq walks back page by page with no gap and no repeat, to the start', () => {
    const { store } = setup(5)
    const seen: unknown[] = []
    let before = 0
    for (let guard = 0; guard < 10; guard++) {
      const p = store.page('main', 0, 2, undefined, before)
      seen.unshift(...texts(p))
      if (!p.has_older) break
      before = p.prev_seq as number
    }
    expect(seen).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })
})

describe('a roll in the middle of a read', () => {
  it('loses nothing: the current file is read first, so lines that were just rolled into .1 are still read', () => {
    const { home, clock } = setup(4)
    const path = tracePath(home, 'main')
    let reads = 0
    // the real read, then the writer rolls the file once the first file has been read
    const store = new TraceStore({
      home,
      now: () => clock.now(),
      clock,
      readText: (p) => {
        let text = ''
        try {
          text = readFileSync(p, 'utf8')
        } catch {
          // none there
        }
        if (++reads === 1) {
          renameSync(path, `${path}.1`)
          writeFileSync(path, '')
        }
        if (!text && !existsSync(p)) throw new Error('ENOENT')
        return text
      },
    })
    expect(store.read('main').map((e) => e.seq)).toEqual([1, 2, 3, 4])
  })
})

it('an ask for what is new reads only the end of the history; a torn line and a roll lose nothing', () => {
  const { home, clock } = setup(700) // more than the first look at the end reads
  const path = tracePath(home, 'main')
  const at = new Date(clock.now()).toISOString()
  let whole = 0
  const readText = (p: string) => (whole++, readFileSync(p, 'utf8'))
  const store = new TraceStore({ home, now: () => clock.now(), clock, readText })
  const after = (seq: number) => store.page('main', seq, 9).events.map((e) => e.seq)
  appendFileSync(
    path,
    `${JSON.stringify({ seq: 701, at, type: 'assistant_message', status: 'completed', text: 'old form' })}\n{"seq":702,"at":"20`,
  )
  expect([after(699), after(701), store.nextSeq('main'), whole]).toEqual([[700, 701], [], 702, 0])
  renameSync(path, `${path}.1`)
  expect(after(699)).toEqual([700, 701])
  writeFileSync(path, '')
  expect([after(699), store.nextSeq('main')]).toEqual([[700, 701], 702])
  writeFileSync(path, `${JSON.stringify({ seq: 702, at, type: 'error', status: 'failed', text: 'new' })}\n`)
  expect(after(699)).toEqual([700, 701, 702])
})

it('a non-SDK thread exposes neither saved nor live text', () => {
  const { home, clock, store } = setup()
  fileSdkStore(home).save('main', {
    entry: WorkerEntry.parse({ state: 'live', tmux: 't-main', cwd: '/nohome/alex/main', runtime: 'sdk' }),
    owed: false,
    start: null,
  })
  store.append('other', { type: 'assistant', message: { content: [{ type: 'text', text: 'private' }] } })
  mkdirSync(join(home, 'threads'), { recursive: true })
  writeFileSync(livePath(home, 'other'), JSON.stringify({ at: clock.now(), texts: ['secret'] }))
  const page = threadTraceService(home, () => clock.now()).page({
    thread_id: 'other',
    after_seq: 0,
    limit: 50,
    live: true,
  } as never)
  expect(page).toEqual({ thread_id: 'other', events: [], next_seq: 0, has_more: false })
})

const lines = (home: string, thread = 'main') =>
  readFileSync(tracePath(home, thread), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
const delta = (id: string, index: number, text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
  message_id: id,
})
const start = (id: string) => ({ type: 'stream_event', event: { type: 'message_start', message: { id } } })
const asst = (id: string, ...content: unknown[]) => ({ type: 'assistant', message: { id, role: 'assistant', content } })

describe('a tool item carries the state of its ask', () => {
  it('writes the ask as an approval_request, then the answer, and the tool result carries the answer', () => {
    const { home, store } = setup()
    store.append(
      'main',
      asst('m1', { type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: 'a', content: 'x' } }),
    )
    store.approval('main', { requestId: 'req1', toolUseId: 'tu1', tool: 'Write', state: 'pending', prompt: 'Write a?' })
    store.approval('main', { requestId: 'req1', toolUseId: 'tu1', tool: 'Write', state: 'accept' })
    store.append('main', {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
    })
    const ls = lines(home)
    expect(ls.find((l) => l.decision === 'accept')).toMatchObject({ requestId: 'req1', toolUseId: 'tu1' })
    expect(ls.find((l) => l.type === 'tool' && l.status === 'completed')).toMatchObject({ approval: 'accept' })
  })
})

describe('partial text is folded', () => {
  it('keeps a stream that broke as an interrupted message, cut at the size cap, before the error', () => {
    const { home, store } = setup()
    store.append('main', start('m1'))
    store.append('main', delta('m1', 0, 'é'.repeat(40_000))) // 80 KB
    store.error('main', 'child died')
    const ls = lines(home)
    expect(ls.map((l) => [l.type, l.status])).toEqual([
      ['assistant_message', 'interrupted'],
      ['error', 'failed'],
    ])
    const text = ls[0]?.text as string
    expect(text).toStartWith('é')
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32 * 1024)
    expect(ls[0]).toMatchObject({ truncated: true })
    expect(readLive(home, 'main', Date.now())).toEqual([])
  })
})
