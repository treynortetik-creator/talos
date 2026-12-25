// "Behind the curtain" paging by seq and its live tail: the store pages backwards from the newest, the runner mirrors streaming text to a
// live file the bridge process reads, and the service answers the new fields only to an ask that carries one (an older app never sees them).
import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkerEntry } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { livePath, readLive, TraceStore, tracePath } from '../../src/sdk-thread/trace.ts'
import { threadTraceService } from '../../src/sdk-thread/trace-service.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(n = 0) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-trace-page-')))
  dirs.push(home)
  const clock = fakeClock()
  const store = new TraceStore({ home, now: () => clock.now(), clock, flushMs: 50 })
  for (let i = 1; i <= n; i++)
    store.append('main', { type: 'assistant', message: { content: [{ type: 'text', text: `m${i}` }] } })
  return { home, clock, store }
}
const texts = (p: { events: readonly object[] }) => p.events.map((e) => (e as { text?: unknown }).text)
const delta = (text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
})
const start = { type: 'stream_event', event: { type: 'message_start', message: { id: 'a1' } } }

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

describe('the live tail', () => {
  it('streaming text is mirrored to a live file the other process can read, and gone once the message is kept', () => {
    const { home, clock, store } = setup()
    store.append('main', start)
    store.append('main', delta('The sea '))
    store.append('main', delta('is wide'))
    clock.advance(60)
    expect(readLive(home, 'main', clock.now())).toEqual(['The sea is wide'])
    store.append('main', {
      type: 'assistant',
      message: { id: 'a1', content: [{ type: 'text', text: 'The sea is wide.' }] },
    })
    expect(readLive(home, 'main', clock.now())).toEqual([])
    expect(readdirSync(join(home, 'threads')).filter((n) => n.includes('live'))).toEqual([])
  })
})

describe('the service', () => {
  const sdk = (home: string, id = 'main') =>
    fileSdkStore(home).save(id, {
      entry: WorkerEntry.parse({ state: 'live', tmux: `t-${id}`, cwd: '/nohome/alex/main', runtime: 'sdk' }),
      owed: false,
      start: null,
    })
  const base = { thread_id: 'main', after_seq: 0, limit: 50 }
  const ask = (o: Record<string, unknown> = {}) => ({ ...base, ...o }) as never

  it('a thread that is not on the SDK gets an empty page and no live text, even with a live file', () => {
    const { home, clock } = setup(1)
    sdk(home)
    mkdirSync(join(home, 'threads'), { recursive: true })
    writeFileSync(livePath(home, 'other'), JSON.stringify({ at: clock.now(), texts: ['secret'] }))
    const a = threadTraceService(home, () => clock.now()).page(ask({ thread_id: 'other', live: true }))
    expect(a).toEqual({ thread_id: 'other', events: [], next_seq: 0, has_more: false })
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
