// The raw feed shows the SDK's own events, so nothing the trace service sends to the app may carry a key or token: a tool result that
// echoed one is cleaned by the same redactor the logs use (packages/protocol/src/redact.ts) before it leaves the Mac.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_FRAME_BYTES, WorkerEntry } from '@talos-app/protocol'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { livePath, TraceStore } from '../../src/sdk-thread/trace.ts'
import { PAGE_BUDGET_BYTES, redactEvent, threadTraceService } from '../../src/sdk-thread/trace-service.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const FAKE = 'sk' + '-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE1234567890'
const setup = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-trace-redact-')))
  dirs.push(home)
  fileSdkStore(home).save('general', {
    entry: WorkerEntry.parse({ state: 'live', tmux: 't-general', cwd: '/home/alex/general', runtime: 'sdk' }),
    owed: false,
    start: null,
  })
  return { home, store: new TraceStore({ home, now: () => Date.now() }) }
}
const ask = (o: Record<string, unknown> = {}) => ({ thread_id: 'general', after_seq: 0, limit: 50, ...o }) as never

describe('an api_retry item', () => {
  it('goes through redactEvent unchanged', () => {
    const item = {
      kind: 'api_retry',
      type: 'api_retry',
      status: 'running',
      seq: 4,
      at: '2026-12-18T10:00:00.000Z',
      attempt: 2,
      maxRetries: 10,
      delayMs: 500,
      errorStatus: 503,
      error: 'server_error',
      noResponse: true,
    }
    expect(redactEvent(item)).toEqual(item)
  })
})

describe('the trace the app reads is redacted', () => {
  it('a token in a tool result or call never reaches the app', () => {
    const { home, store } = setup()
    store.append('general', {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: `echo API_KEY=${FAKE}` } }] },
    })
    store.append('general', {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: `ANTHROPIC_API_KEY=${FAKE}\nok` }] },
    })
    const wire = JSON.stringify(threadTraceService(home).page(ask()))
    expect(wire).toContain('ok')
    expect(wire).not.toContain('FAKEFAKEFAKE')
  })

  it('streaming text in the live file is cleaned too', () => {
    const { home } = setup()
    mkdirSync(join(home, 'threads'), { recursive: true })
    writeFileSync(livePath(home, 'general'), JSON.stringify({ at: Date.now(), texts: [`token: ${FAKE}`] }))
    const wire = JSON.stringify(threadTraceService(home).page(ask({ live: true })))
    expect(wire).not.toContain('FAKEFAKEFAKE')
  })

  it('keeps the shape: seq, type and time pass through, and the text beside a secret stays', () => {
    const { home, store } = setup()
    store.append('general', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: `keep this words, then password=${FAKE}` }] },
    })
    const p = threadTraceService(home).page(ask())
    expect(p.events[0]).toMatchObject({ seq: 1, type: 'assistant_message', kind: 'assistant_message' })
    const text = (p.events[0] as unknown as { text: string }).text
    expect(text).toContain('keep this words')
    expect(text).not.toContain('FAKEFAKEFAKE') // identity would leave it in
  })

  it('structured name/value secrets go, nested ones too, and a secret used as a key', () => {
    const e = redactEvent({
      seq: 4,
      type: 'tool',
      input: {
        password: 'hunter2',
        token: 'abc123',
        api_key: 'xyz9',
        env: { DB_PASSWORD: 'p@ss w0rd' },
        [FAKE]: 1,
        ok: 'fine',
      },
    })
    const wire = JSON.stringify(e)
    for (const bad of ['hunter2', 'abc123', 'xyz9', 'p@ss w0rd', 'FAKEFAKEFAKE']) expect(wire).not.toContain(bad)
    expect(wire).toContain('fine')
    expect(e.seq).toBe(4)
  })

  it('identifier fields survive: a Vertex tool id and a uuid are not turned into [redacted]', () => {
    const id = 'toolu_vrtx_01AbCdEfGhIjKlMnOpQrStUv'
    const sid = '0b9f1c52-7e0a-4f5e-9d3e-5d2a8c1b6e77'
    const e = redactEvent({
      seq: 2,
      at: '2026-12-13T11:40:16.232Z',
      type: 'tool',
      toolUseId: id,
      sessionId: sid,
      id: sid,
    })
    expect(e).toMatchObject({ seq: 2, toolUseId: id, sessionId: sid, id: sid, type: 'tool' })
  })

  it('usage counters under names like output_tokens stay numbers', () => {
    const e = redactEvent({ seq: 1, type: 'turn_end', usage: { input_tokens: 12, output_tokens: 340 } })
    expect(e).toMatchObject({ usage: { input_tokens: 12, output_tokens: 340 } })
  })

  it('numbers and flags under secret names go; counters under *_tokens, *_count and max_* stay', () => {
    const e = redactEvent({
      seq: 1,
      type: 'tool',
      input: { pin: 1234, password: 987654, api_key: 123456789, secret: true, 'x-auth-token': 42 },
      usage: {
        output_tokens: 3,
        maxTokens: 9,
        cache_read_input_tokens: 4,
        retry_count: 2,
        token_count: 7,
        spinning: 5,
      },
    })
    const wire = JSON.stringify(e)
    for (const bad of ['1234', '987654', '123456789', '"secret":true', '"x-auth-token":42'])
      expect(wire).not.toContain(bad)
    expect(e).toMatchObject({
      usage: {
        output_tokens: 3,
        maxTokens: 9,
        cache_read_input_tokens: 4,
        retry_count: 2,
        token_count: 7,
        spinning: 5,
      },
    })
  })

  it('an identifier field that holds a key is cleaned, not trusted', () => {
    const e = redactEvent({
      seq: 1,
      type: 'tool',
      toolUseId: FAKE,
      id: `Bearer abc.def`,
      requestId: 'ghp_FAKEFAKEFAKEFAKEFAKE1234',
      sessionId: 'has space and=eq',
    })
    const wire = JSON.stringify(e)
    for (const bad of ['FAKEFAKEFAKE', 'abc.def', 'has space']) expect(wire).not.toContain(bad)
    expect(e).toMatchObject({ seq: 1, type: 'tool' })
  })

  it('an event that cannot be cleaned sends its ids only, never the raw event', () => {
    const cyc: Record<string, unknown> = { seq: 1, at: 'x', kind: 'tool', secret: FAKE }
    cyc.self = cyc
    const e = redactEvent(cyc)
    expect(e).toEqual({ kind: 'tool', at: 'x', seq: 1, redacted: true })
  })

  it('a page of dense short secrets, longer once cleaned, still fits the frame limit and says more is kept', () => {
    const { home, store } = setup()
    const dense = 'password=a '.repeat(150)
    for (let i = 0; i < 400; i++)
      store.append('general', { type: 'assistant', message: { content: [{ type: 'text', text: dense }] } })
    const a = threadTraceService(home).page(ask({ limit: 400 }))
    expect(Buffer.byteLength(JSON.stringify(a))).toBeLessThanOrEqual(MAX_FRAME_BYTES)
    expect(Buffer.byteLength(JSON.stringify(a.events))).toBeLessThanOrEqual(PAGE_BUDGET_BYTES)
    expect(a.has_more).toBe(true)
    expect(a.next_seq).toBe(a.events[a.events.length - 1]?.seq as number)
    const b = threadTraceService(home).page(ask({ before_seq: 0, limit: 400 })) as {
      prev_seq: number
      has_older: boolean
      events: { seq: number }[]
    }
    expect(Buffer.byteLength(JSON.stringify(b.events))).toBeLessThanOrEqual(PAGE_BUDGET_BYTES)
    expect(b.has_older).toBe(true)
    expect(b.prev_seq).toBe(b.events[0]?.seq as number)
  })
})
