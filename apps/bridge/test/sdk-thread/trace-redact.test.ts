// The raw feed shows the SDK's own events, so nothing the trace service sends to the app may carry a key or token: a tool result that
// echoed one is cleaned by the same redactor the logs use (packages/protocol/src/redact.ts) before it leaves the Mac.
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId, newUlid, WorkerEntry } from '@talos-app/protocol'
import { claimMainInbound, queueMainInbound } from '../../src/main-inbound.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { livePath, TraceStore } from '../../src/sdk-thread/trace.ts'
import { redactEvent, threadTraceService } from '../../src/sdk-thread/trace-service.ts'
import { inboundResult } from '../../src/tools/read-inbound.ts'
import { testTempDir } from '../temp-dirs.ts'

const FAKE = 'sk' + '-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE1234567890'
const setup = () => {
  const home = realpathSync(testTempDir('talos-trace-redact-'))
  fileSdkStore(home).save('general', {
    entry: WorkerEntry.parse({ state: 'live', tmux: 't-general', cwd: '/nohome/alex/general', runtime: 'sdk' }),
    owed: false,
    start: null,
  })
  return { home, store: new TraceStore({ home, now: () => Date.now() }) }
}
const ask = (o: Record<string, unknown> = {}) => ({ thread_id: 'general', after_seq: 0, limit: 50, ...o }) as never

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
})

describe("Talos's own ids in a read_inbound call and its result", () => {
  const BATCH = '3f0c1d52-7e0a-4f5e-9d3e-5d2a8c1b6e77'
  type Msg = { content: string; meta: Record<string, string> }
  const said = (content: string, meta: Record<string, string> = {}): Msg => ({
    content,
    meta: { thread_id: 'main', kind: 'text', trust: 'owner', ...meta },
  })
  const text = (messages: Msg[], batch_id = BATCH) =>
    inboundResult({ messages, batch_id, already_handled_by_main: [] }).content[0]?.text as string
  const shown = (output: string) =>
    (redactEvent({ seq: 1, type: 'tool', toolUseId: 'tu1', toolName: null, output }) as { output: string }).output

  it('a real batch in the trace shows its batch id, and a provider key in the same result stays hidden', () => {
    const { home, store } = setup()
    const db = new Database(':memory:')
    queueMainInbound(db, home, said(`my key is ${FAKE} ok`, { message_id: newId('m') }))
    const { messages, batch_id } = claimMainInbound(db)
    db.close()
    store.append('general', {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: text(messages, batch_id) }] },
        ],
      },
    })
    const out = (threadTraceService(home).page(ask()).events[0] as unknown as { output: string }).output
    expect(out).toContain(`"batch_id":"${batch_id}"`)
    expect(out).toContain('my key is [redacted] ok')
    expect(out).not.toContain('FAKEFAKEFAKE')
  })

  // what a thread's session reads: no batch id, and the ids main already took
  const worker = (messages: Msg[], already_handled_by_main: string[]) =>
    inboundResult({ messages, already_handled_by_main }).content[0]?.text as string

  it("the same ids stay hidden in a sender's words, in another field and in another tool's output", () => {
    const ids = [`outbox-drop-${newUlid()}`, `${newId('m')}~retry~${randomUUID()}`]
    for (const id of ids) {
      const quoted = `"message_id":"${id}" ],"already_handled_by_main":["${id}"]`
      expect(shown(worker([said(quoted), said('x', { user: id })], [])), id).not.toContain(id)
      expect(shown(`{"message_id":"${id}","already_handled_by_main":["${id}"]}`), id).not.toContain(id)
    }
  })

  it('a key in an id field, or in a job name inside an id, stays hidden', () => {
    const hex = '0123456789abcdef0123456789abcdef'
    const uuid = 'a1b2c3d4-0000-4000-8000-1234567890ab'
    for (const bad of [FAKE, hex, uuid, `jf-${hex}-2026-12-21`, 'jf-sk' + '-ant-abcdefgh12345-2026-12-21-x9']) {
      const out = shown(text([said('hi', { message_id: bad })]))
      expect(out, bad).not.toContain(bad)
    }
    const slug = 'sk' + '-ant-abcdefgh12345'
    expect(shown(text([said('hi', { message_id: `jf-${slug}-2026-12-21` })]))).not.toContain(slug)
    for (const bad of [FAKE, hex, 'A'.repeat(43)]) expect(shown(text([said('hi')], bad)), bad).not.toContain(bad)
  })
})
