// The recorder script (scripts/record-sdk-fixture.ts) refuses to make a model call without --yes-real-model, and says what it would write.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('record-sdk-fixture', () => {
  it('asks for no MCP servers of this machine, no settings sources and no tools by default', async () => {
    const { queryOptions } = await import('../../scripts/record-sdk-fixture.ts')
    const o = queryOptions('/tmp/x', { name: 'n', prompt: 'p' })
    expect(o.strictMcpConfig).toBe(true)
    expect(o.mcpServers).toEqual({})
    expect(o.settingSources).toEqual([])
    expect(o.tools).toEqual([])
    expect(o.includePartialMessages).toBe(true)
    expect(o.model).toBe('sonnet')
  })

  it('without --yes-real-model prints its plan, exits 2 and writes nothing', async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-rec-')))
    dirs.push(d)
    const out = join(d, 'x.jsonl')
    const p = Bun.spawn(['bun', join(import.meta.dir, '..', '..', 'scripts', 'record-sdk-fixture.ts'), '--out', out], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [so, se, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    expect(code).toBe(2)
    expect(so).toContain('ONE real Claude Agent SDK query')
    expect(so).toContain(out)
    expect(se).toContain('--yes-real-model')
    expect(existsSync(out)).toBe(false)
  })
  it('an input with "ask" answers every tool ask that way and notes each ask in the recording, in order', async () => {
    const { queryOptions } = await import('../../scripts/record-sdk-fixture.ts')
    const notes: unknown[] = []
    const allow = queryOptions('/tmp/x', { name: 'n', prompt: 'p', tools: ['Write'], ask: 'allow' }, notes)
    expect(allow.permissionMode).toBe('default')
    const a = await allow.canUseTool?.('Write', { file_path: 'a.txt' }, {
      signal: new AbortController().signal,
    } as never)
    expect(a).toEqual({ behavior: 'allow', updatedInput: { file_path: 'a.txt' } })
    const deny = queryOptions('/tmp/x', { name: 'n', prompt: 'p', tools: ['Write'], ask: 'deny' }, notes)
    const d = await deny.canUseTool?.('Write', {}, { signal: new AbortController().signal } as never)
    expect(d).toMatchObject({ behavior: 'deny' })
    expect(notes).toEqual([
      { type: 'fixture_ask', tool: 'Write', answer: 'allow' },
      { type: 'fixture_ask', tool: 'Write', answer: 'deny' },
    ])
    expect(queryOptions('/tmp/x', { name: 'n', prompt: 'p' }, notes).canUseTool).toBeUndefined()
  })

  it('reads "ask" and "abortAfterFirstDelta" from an input file, and refuses a bad "ask"', async () => {
    const { readInput } = await import('../../scripts/record-sdk-fixture.ts')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fixture-input-')))
    try {
      const f = join(dir, 'i.json')
      await Bun.write(f, JSON.stringify({ name: 'crash', prompt: 'p', abortAfterFirstDelta: true, ask: 'deny' }))
      expect(readInput(f)).toMatchObject({ name: 'crash', abortAfterFirstDelta: true, ask: 'deny' })
      await Bun.write(f, JSON.stringify({ name: 'x', prompt: 'p', ask: 'maybe' }))
      expect(() => readInput(f)).toThrow('"ask"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('a crash fixture stops at the first piece of text: only a text delta counts', async () => {
    const { isTextDelta } = await import('../../scripts/record-sdk-fixture.ts')
    const ev = (type: string, delta?: string) => ({
      type: 'stream_event',
      event: { type, ...(delta ? { delta: { type: delta } } : {}) },
    })
    expect(isTextDelta(ev('content_block_delta', 'text_delta'))).toBe(true)
    expect(isTextDelta(ev('message_start'))).toBe(false)
    expect(isTextDelta(ev('content_block_delta', 'input_json_delta'))).toBe(false)
    expect(isTextDelta({ type: 'assistant' })).toBe(false)
  })
})
