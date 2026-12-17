import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normaliseToolResponse } from '../../src/apps/captures.js'

const base = mkdtempSync(join(tmpdir(), 'talos space path '))
afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('a large MCP-app result saved under a path with a space', () => {
  test('is read back, not reported as too large', () => {
    const tr = join(base, 'my proj', 'sess1', 'tool-results')
    mkdirSync(tr, { recursive: true })
    const f = join(tr, 'mcp-srv-tool.txt')
    writeFileSync(f, '{"ok":"data"}')
    const ctx = {
      server: 'srv',
      tool: 'tool',
      transcript_path: join(base, 'my proj', 't.jsonl'),
      session_id: 'sess1',
      nowMs: Date.now(),
    }
    const resp = `Error: result (15 characters) exceeds maximum allowed tokens. Output has been saved to ${f}.`
    expect(normaliseToolResponse(resp, ctx)).toEqual({
      result: expect.objectContaining({ structuredContent: { ok: 'data' } }),
    })
  })
})
