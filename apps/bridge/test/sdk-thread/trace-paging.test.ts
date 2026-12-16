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
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  THREAD_TRACE_FEATURE,
  THREAD_TRACE_LIVE_MAX,
  THREAD_TRACE_PAGE_FEATURE,
  WorkerEntry,
} from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { bridgeFeatures } from '../../src/handshake.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { LIVE_STALE_MS, livePath, readLive, TraceStore, tracePath } from '../../src/sdk-thread/trace.ts'
import { LIVE_BUDGET_BYTES, PAGE_BUDGET_BYTES, threadTraceService } from '../../src/sdk-thread/trace-service.ts'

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
  it('forward paging is as it was: after_seq, limit, next_seq, has_more', () => {
    const { store } = setup(5)
    const p = store.page('main', 1, 2)
    expect(texts(p)).toEqual(['m2', 'm3'])
    expect(p).toMatchObject({ next_seq: 3, has_more: true })
    expect(store.page('main', 3, 10)).toMatchObject({ next_seq: 5, has_more: false })
  })

  it('before_seq 0 is the newest page, still oldest first, and says more is kept before it', () => {
    const { store } = setup(5)
    const p = store.page('main', 0, 2, undefined, 0)
    expect(texts(p)).toEqual(['m4', 'm5'])
    expect(p).toMatchObject({ prev_seq: 4, next_seq: 5, has_older: true, has_more: false })
  })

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

  it('before_seq below the first kept item is an empty page with nothing older', () => {
    const { store } = setup(3)
    expect(store.page('main', 0, 5, undefined, 1)).toMatchObject({ events: [], has_older: false })
  })

  it('the byte cap cuts a backward page from the old end, keeping the newest, and has_older says so', () => {
    const { store } = setup(4)
    const p = store.page('main', 0, 50, 400, 0)
    expect(p.events.length).toBeLessThan(4)
    expect(p.events.length).toBeGreaterThan(0)
    expect(p.events[p.events.length - 1]?.seq).toBe(4)
    expect(p.has_older).toBe(true)
  })

  it('the cap still lets one item through when it alone is over the bytes', () => {
    const { store } = setup(2)
    expect(store.page('main', 0, 50, 1, 0).events).toHaveLength(1)
  })

  it('after_seq and before_seq together are a window', () => {
    const { store } = setup(6)
    expect(texts(store.page('main', 1, 10, undefined, 5))).toEqual(['m2', 'm3', 'm4'])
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

  it('a live file whose runner stopped touching it is stale and shows nothing', () => {
    const { home, clock, store } = setup()
    store.append('main', start)
    store.append('main', delta('half a sen'))
    clock.advance(60)
    expect(readLive(home, 'main', clock.now())).toEqual(['half a sen'])
    expect(readLive(home, 'main', clock.now() + LIVE_STALE_MS + 1)).toEqual([])
  })

  it('a file that does not read, or names no texts, is none (never a throw)', () => {
    const { home } = setup()
    mkdirSync(join(home, 'threads'), { recursive: true })
    writeFileSync(livePath(home, 'main'), '{not json')
    expect(readLive(home, 'main', 1)).toEqual([])
    writeFileSync(livePath(home, 'main'), JSON.stringify({ at: 1, texts: 'x' }))
    expect(readLive(home, 'main', 1)).toEqual([])
  })

  it('closing the store clears what it was streaming', () => {
    const { home, clock, store } = setup()
    store.append('main', start)
    store.append('main', delta('abc'))
    clock.advance(60)
    store.close()
    expect(readLive(home, 'main', clock.now())).toEqual([])
  })
})

describe('the service', () => {
  const sdk = (home: string, id = 'main') =>
    fileSdkStore(home).save(id, {
      entry: WorkerEntry.parse({ state: 'live', tmux: `t-${id}`, cwd: '/home/alex/main', runtime: 'sdk' }),
      owed: false,
      start: null,
    })
  const base = { thread_id: 'main', after_seq: 0, limit: 50 }
  const ask = (o: Record<string, unknown> = {}) => ({ ...base, ...o }) as never

  it('an old ask gets the old answer: none of the new fields', () => {
    const { home, store } = setup(2)
    sdk(home)
    store.close()
    const a = threadTraceService(home).page(ask())
    expect(Object.keys(a).sort()).toEqual(['events', 'has_more', 'next_seq', 'thread_id'])
  })

  it('a before_seq ask gets the newest page with prev_seq and has_older', () => {
    const { home } = setup(4)
    sdk(home)
    const a = threadTraceService(home).page(ask({ limit: 2, before_seq: 0 }))
    expect(texts(a)).toEqual(['m3', 'm4'])
    expect(a).toMatchObject({ prev_seq: 3, has_older: true })
    expect('live' in a).toBe(false)
  })

  it('a live ask carries the streaming text as a running item with the next seq, and an empty list when none streams', () => {
    const { home, clock, store } = setup(2)
    sdk(home)
    const svc = threadTraceService(home, () => clock.now())
    expect(svc.page(ask({ live: true }))).toMatchObject({ live: [] })
    store.append('main', start)
    store.append('main', delta('so far'))
    clock.advance(60)
    const a = svc.page(ask({ live: true }))
    expect(a.live).toMatchObject([
      {
        seq: 3,
        type: 'assistant_message',
        kind: 'assistant_message',
        status: 'running',
        streaming: true,
        text: 'so far',
      },
    ])
  })

  it('a live item’s seq stays past a saved cursor when retention emptied the trace', () => {
    const { home, clock, store } = setup(2)
    sdk(home)
    clock.advance(8 * 86_400_000)
    store.pruneAll()
    store.append('main', start)
    store.append('main', delta('new'))
    clock.advance(60)
    expect(threadTraceService(home, () => clock.now()).page(ask({ live: true })).live).toMatchObject([{ seq: 3 }])
  })

  it('live items are capped at the frame limit', () => {
    const { home, clock } = setup(1)
    sdk(home)
    mkdirSync(join(home, 'threads'), { recursive: true })
    writeFileSync(
      livePath(home, 'main'),
      JSON.stringify({ at: clock.now(), texts: Array.from({ length: THREAD_TRACE_LIVE_MAX + 5 }, (_, i) => `t${i}`) }),
    )
    const a = threadTraceService(home, () => clock.now()).page(ask({ live: true }))
    expect(a.live).toHaveLength(THREAD_TRACE_LIVE_MAX)
  })

  it('a thread that is not on the SDK gets an empty page and no live text, even with a live file', () => {
    const { home, clock } = setup(1)
    sdk(home)
    mkdirSync(join(home, 'threads'), { recursive: true })
    writeFileSync(livePath(home, 'other'), JSON.stringify({ at: clock.now(), texts: ['secret'] }))
    const a = threadTraceService(home, () => clock.now()).page(ask({ thread_id: 'other', live: true }))
    expect(a).toEqual({ thread_id: 'other', events: [], next_seq: 0, has_more: false })
  })
})

describe('the feature list', () => {
  it('lists thread-trace-page/1 right after thread-trace/1, only while an SDK thread exists', () => {
    const on = bridgeFeatures({ threadTrace: { available: true } })
    expect(on.at(-3)).toBe(THREAD_TRACE_FEATURE) // ready-64/1 stays last
    expect(on.at(-2)).toBe(THREAD_TRACE_PAGE_FEATURE)
    const off = bridgeFeatures({ threadTrace: { available: false } })
    expect(off).not.toContain(THREAD_TRACE_PAGE_FEATURE)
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

  it('a line in both files (read before and after the roll) is one item', () => {
    const { home } = setup(3)
    const path = tracePath(home, 'main')
    writeFileSync(`${path}.1`, readFileSync(path, 'utf8'))
    expect(new TraceStore({ home, now: () => 0 }).read('main').map((e) => e.seq)).toEqual([1, 2, 3])
  })
})

describe('a live file a dead runner left behind', () => {
  const old = (f: string, ageMs: number) => {
    const t = (Date.now() - ageMs) / 1000
    utimesSync(f, t, t)
  }
  const threads = (home: string) => join(home, 'threads')

  it('pruneAll removes live files and temp files older than the stale limit, and keeps fresh ones', () => {
    const { home } = setup(1)
    writeFileSync(livePath(home, 'dead'), '{}')
    writeFileSync(livePath(home, 'busy'), '{}')
    writeFileSync(join(threads(home), '.abc123.tmp'), 'x')
    writeFileSync(join(threads(home), '.fresh1.tmp'), 'x')
    writeFileSync(join(threads(home), 'keep.txt'), 'x')
    old(livePath(home, 'dead'), LIVE_STALE_MS + 60_000)
    old(join(threads(home), '.abc123.tmp'), LIVE_STALE_MS + 60_000)
    new TraceStore({ home, now: () => Date.now() }).pruneAll()
    const left = readdirSync(threads(home)).sort()
    expect(left).toContain('busy.trace.live.json')
    expect(left).toContain('.fresh1.tmp')
    expect(left).toContain('keep.txt')
    expect(left).not.toContain('dead.trace.live.json')
    expect(left).not.toContain('.abc123.tmp')
  })

  it('clearLive (a session starts) removes the thread’s live file and the text held for it, and leaves other threads alone', () => {
    const { home, clock, store } = setup()
    store.append('main', start)
    store.append('main', delta('half'))
    clock.advance(60)
    writeFileSync(livePath(home, 'other'), JSON.stringify({ at: clock.now(), texts: ['x'] }))
    store.clearLive('main')
    expect(readLive(home, 'main', clock.now())).toEqual([])
    expect(store.live('main')).toEqual([])
    expect(readLive(home, 'other', clock.now())).toEqual(['x'])
  })
})

describe('the byte budget', () => {
  it('page and live text together stay under the budget: big live text leaves the page less room', () => {
    const { home, clock, store } = setup()
    const big = 'w'.repeat(30_000)
    for (let i = 0; i < 12; i++)
      store.append('main', { type: 'assistant', message: { content: [{ type: 'text', text: big }] } })
    fileSdkStore(home).save('main', {
      entry: WorkerEntry.parse({ state: 'live', tmux: 't-main', cwd: '/home/alex/main', runtime: 'sdk' }),
      owed: false,
      start: null,
    })
    writeFileSync(
      livePath(home, 'main'),
      JSON.stringify({ at: clock.now(), texts: Array.from({ length: 8 }, () => 'l'.repeat(30_000)) }),
    )
    const a = threadTraceService(home, () => clock.now()).page({
      thread_id: 'main',
      after_seq: 0,
      limit: 50,
      live: true,
    } as never)
    const bytes = Buffer.byteLength(JSON.stringify(a))
    expect(bytes).toBeLessThanOrEqual(PAGE_BUDGET_BYTES + 2048)
    const liveBytes = Buffer.byteLength(JSON.stringify(a.live))
    expect(liveBytes).toBeLessThanOrEqual(LIVE_BUDGET_BYTES + 2048)
    expect(a.events.length).toBeGreaterThan(0)
  })
})
