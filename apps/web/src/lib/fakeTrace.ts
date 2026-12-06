// "Behind the curtain" in fake mode (VITE_FAKE=1): a made-up trace of an SDK thread, so the sheet and its browser tests run with no relay.
// It pages like the bridge: forward from `afterSeq`, or the newest `limit` items below `beforeSeq`. A test drives it through
// `client.fakeTrace`: `add` keeps a new item (the next seq), `stream` sets the text that is still streaming, `fail` makes the next read fail.
import { TalosClientError } from './client.ts'
import type { TraceClient, TracePage, TraceRaw } from './traceClient.ts'

export type FakeTrace = TraceClient & {
  /** Keeps one more item (type and fields as the bridge keeps them); returns its seq. */
  add(item: Record<string, unknown> & { type: string }): number
  /** Sets the text still streaming (null: none). */
  stream(text: string | null): void
  /** The next read is refused with `mac_offline`. */
  fail(): void
  /** The next forward read of two or more items leaves out the first (the bridge read while the file rolled). */
  dropFirstOnce(): void
  /** Every item kept, oldest first. */
  readonly items: readonly TraceRaw[]
  /** How many reads were made (a test checks that polling stops when the sheet closes). */
  readonly reads: number
}

const BASE = Date.parse('2026-10-28T15:00:00.000Z')

/** A conversation long enough to scroll: a message, a tool call and its result, a question, then more, ending with an error. */
export function demoTrace(n = 60): TraceRaw[] {
  const out: TraceRaw[] = []
  const at = (i: number) => new Date(BASE + i * 4000).toISOString()
  const push = (o: Record<string, unknown> & { type: string }) =>
    out.push({ ...o, seq: out.length + 1, at: at(out.length), kind: o.type })
  push({
    type: 'session_init',
    status: 'completed',
    permissionMode: 'default',
    mcpServers: [],
    hasReadInbound: true,
    hasReply: true,
  })
  for (let i = 0; out.length < n; i++) {
    push({ type: 'user_message', status: 'completed', text: `Question ${i + 1}: how does the sample job behave?` })
    push({ type: 'assistant_message', status: 'completed', text: `Looking at the sample job, step ${i + 1}.` })
    push({
      type: 'tool',
      status: 'running',
      toolUseId: `toolu_${i}`,
      toolName: i % 3 === 2 ? 'Bash' : 'Read',
      input: i % 3 === 2 ? { command: 'ls /home/alex/work' } : { file_path: '/home/alex/work/notes.txt' },
      approval: i % 3 === 2 ? 'accept' : undefined,
    })
    push({
      type: 'tool',
      status: 'completed',
      toolUseId: `toolu_${i}`,
      toolName: null,
      input: null,
      output: `result ${i + 1}: ok`,
      isError: false,
    })
    if (i === 4) push({ type: 'error', status: 'failed', text: 'The connection dropped; the session restarted.' })
  }
  return out.slice(0, n)
}

export function createFakeTrace(deps: { macOnline: () => boolean }): FakeTrace {
  const items: TraceRaw[] = demoTrace()
  let streaming: string | null = null
  let failNext = false
  let dropNext = false
  let reads = 0
  return {
    async page(a): Promise<TracePage> {
      reads++
      if (!deps.macOnline() || failNext) {
        failNext = false
        throw new TalosClientError('mac_offline', 'Your computer is offline.')
      }
      const after = a.afterSeq ?? 0
      const pool = items.filter(
        (e) => e.seq > after && (a.beforeSeq === undefined || a.beforeSeq === 0 || e.seq < a.beforeSeq),
      )
      const take = a.beforeSeq === undefined ? pool.slice(0, a.limit) : pool.slice(Math.max(0, pool.length - a.limit))
      if (dropNext && a.beforeSeq === undefined && take.length > 1) {
        dropNext = false
        take.shift()
      }
      const first = take[0]
      const last = take[take.length - 1]
      const lastSeq = items[items.length - 1]?.seq ?? 0
      return {
        items: take.map((e) => ({ ...e })),
        nextSeq: last?.seq ?? after,
        hasMore: a.beforeSeq === undefined ? take.length < pool.length : lastSeq > (last?.seq ?? after),
        prevSeq: first?.seq ?? a.beforeSeq ?? 0,
        hasOlder: first ? items.some((e) => e.seq > after && e.seq < first.seq) : false,
        live:
          a.live && streaming
            ? [
                {
                  seq: lastSeq + 1,
                  at: new Date(BASE).toISOString(),
                  kind: 'assistant_message',
                  type: 'assistant_message',
                  status: 'running',
                  streaming: true,
                  text: streaming,
                },
              ]
            : [],
      }
    },
    add(item) {
      const seq = (items[items.length - 1]?.seq ?? 0) + 1
      items.push({ ...item, seq, at: new Date(BASE + seq * 4000).toISOString(), kind: item.type })
      return seq
    },
    stream(text) {
      streaming = text
    },
    fail() {
      failNext = true
    },
    dropFirstOnce() {
      dropNext = true
    },
    get items() {
      return items
    },
    get reads() {
      return reads
    },
  }
}
