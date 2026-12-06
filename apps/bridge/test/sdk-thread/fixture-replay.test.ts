// The replay reader (test/sdk-thread/fixture-replay.ts) turns a recorded fixture back into the stream the SDK's query gives.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseFixture, replayFixture, serializeFixture } from './fixture-replay.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const hand: unknown[] = [
  { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000001' },
  { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] } },
  { type: 'result', subtype: 'success', is_error: false },
]

describe('fixture replay', () => {
  it('round-trips a small hand-written fixture through a file as an async stream', async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-fixture-')))
    dirs.push(d)
    const file = join(d, 'small.jsonl')
    writeFileSync(file, serializeFixture(hand))
    const seen: unknown[] = []
    for await (const m of replayFixture(file)) seen.push(m)
    expect(seen).toEqual(hand)
  })

  it('skips blank lines and names the line of one that is not JSON', () => {
    expect(parseFixture(`${JSON.stringify(hand[0])}\n\n${JSON.stringify(hand[3])}\n`) as unknown[]).toEqual([
      hand[0],
      hand[3],
    ])
    expect(() => parseFixture(`${JSON.stringify(hand[0])}\nnot json\n`)).toThrow(/line 2/)
  })
})
