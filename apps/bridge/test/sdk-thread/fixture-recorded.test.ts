// The three recorded fixtures (scripts/record-sdk-fixture.ts, real Sonnet runs, scrubbed): each replays as the stream the runner
// will see, folds through the text coalescer to the reply, and stays clean under the scrub's own leak check.
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newScrubState, scrubSdkRecording } from '../../src/sdk-thread/fixture-scrub.ts'
import { makeTextCoalescer } from '../../src/sdk-thread/text-coalescer.ts'
import { FIXTURE_DIR, replayFixture } from './fixture-replay.ts'

type M = {
  type?: string
  subtype?: string
  event?: { type?: string; delta?: { type?: string; text?: string } }
} & Record<string, unknown>

async function all(name: string): Promise<M[]> {
  const out: M[] = []
  for await (const m of replayFixture(name)) out.push(m as M)
  return out
}

/** The reply's text, folded through the coalescer the way a live stream would be. */
function folded(ms: M[]): string {
  let last = ''
  // complete() flushes, so the window's timer never has to fire
  const clock = { setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>, clearTimeout: () => {} }
  const c = makeTextCoalescer({ flushMs: 50, onUpdate: (u) => (last = u.text), clock })
  for (const m of ms)
    if (m.type === 'stream_event' && m.event?.delta?.type === 'text_delta')
      c.append({ turnId: 't', itemId: 'reply', delta: m.event.delta.text ?? '' })
  c.complete({ turnId: 't', itemId: 'reply' })
  c.close()
  return last
}

describe('recorded fixtures', () => {
  it('simple: one turn, text streamed, a success result whose text is what the deltas spell', async () => {
    const ms = await all('simple')
    expect(ms[0]).toMatchObject({ type: 'system', subtype: 'init' })
    const result = ms.at(-1) as M & { result: string }
    expect(result).toMatchObject({ type: 'result', subtype: 'success' })
    expect(folded(ms)).toBe(result.result)
  })

  it('tool-ask: the tool call, then the ask, then its result, then a success result', async () => {
    const ms = await all('tool-ask')
    const at = (pred: (m: M) => boolean) => ms.findIndex(pred)
    const call = at((m) => m.type === 'assistant' && JSON.stringify(m).includes('"type":"tool_use"'))
    const ask = at((m) => m.type === 'fixture_ask')
    const answer = at((m) => m.type === 'user' && JSON.stringify(m).includes('"type":"tool_result"'))
    expect(call).toBeGreaterThan(-1)
    expect(ask).toBeGreaterThan(call)
    expect(answer).toBeGreaterThan(ask)
    expect(ms[ask]).toEqual({ type: 'fixture_ask', tool: 'Write', answer: 'allow' })
    expect(ms.at(-1)).toMatchObject({ type: 'result', subtype: 'success' })
  })

  it('crash: the stream stops mid-reply with no result', async () => {
    const ms = await all('crash')
    expect(ms.some((m) => m.type === 'result')).toBe(false)
    expect(ms.at(-1)).toEqual({ type: 'fixture_end', reason: 'aborted' })
    expect(folded(ms).length).toBeGreaterThan(0)
  })

  it.each(['simple', 'tool-ask', 'crash'])(
    '%s is already clean: the scrub finds no leak and changes nothing',
    (name) => {
      const lines = readFileSync(join(FIXTURE_DIR, `${name}.jsonl`), 'utf8')
        .trim()
        .split('\n')
      const recorded = lines.map((l) => JSON.parse(l))
      // A committed recording is independent of the account running the replay.
      const state = newScrubState({ home: '/home/fixture-owner', user: 'fixture-owner' })
      const again = scrubSdkRecording(recorded, state)
      expect(again.leaks).toEqual([])
      expect(again.messages).toEqual(recorded)
    },
  )
})
