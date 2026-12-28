import { describe, expect, test } from 'bun:test'
import { existsSync, statSync } from 'node:fs'
import { fakeClock } from '@talos-app/testkit'
import * as replies from '../src/sdk-thread/live-reply.ts'
import { testTempDir } from './temp-dirs.ts'

const TEXT = 'Line one "quoted"\nTab\there, back\\slash, caf\u00e9, and an emoji \u{1F600} at the end.'
const full = JSON.stringify({ text: TEXT, thread_id: 'general' })

test('readReplyInput grows character by character, shows only whole escapes and ends with the full text', () => {
  let last = ''
  for (let n = 0; n <= full.length; n++) {
    const text = replies.readReplyInput(full.slice(0, n)).text ?? ''
    expect(TEXT.startsWith(text)).toBe(true) // always a true start of the final text
    expect(text.length).toBeGreaterThanOrEqual(last.length) // never shrinks
    expect(text).not.toMatch(/[\ud800-\udbff]$/) // no half an emoji
    last = text
  }
  expect(last).toBe(TEXT)
})

function rig() {
  const h = testTempDir('live-reply-')
  const clock = fakeClock()
  const live = new replies.LiveReply({
    home: h,
    now: clock.now,
    later: (fn, ms) => {
      const timer = clock.setTimeout(fn, ms)
      return () => clock.clearTimeout(timer)
    },
  })
  const root = (event: unknown) => live.onMessage({ type: 'stream_event', parent_tool_use_id: null, event })
  const start = (index: number, name = 'mcp__talos-app__reply', id = 'toolu_01') =>
    root({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } })
  const delta = (index: number, partial_json: string) =>
    root({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
  return { h, live, tick: clock.advance, root, start, delta, file: () => replies.readLiveReply(h) }
}

describe('LiveReply: the file the bridge watches', () => {
  test('writes thread and text so far, at most every 150 ms, and the last text equals the tool input exactly', () => {
    const r = rig()
    r.start(1)
    r.delta(1, '{"thread_id":"general","text":"Hel')
    expect(r.file()).toMatchObject({ key: 'toolu_01', thread: 'general', text: 'Hel', done: false })
    r.delta(1, 'lo wor')
    expect(r.file()?.text).toBe('Hel') // inside the 150 ms: not written yet
    r.tick(replies.LIVE_REPLY_EVERY_MS)
    expect(r.file()?.text).toBe('Hello wor')
    r.delta(1, 'ld"}')
    r.root({ type: 'content_block_stop', index: 1 })
    expect(r.file()).toMatchObject({ text: 'Hello world', done: true }) // the end is written at once
    expect(statSync(replies.liveReplyPath(r.h)).mode & 0o777).toBe(0o600)
  })

  test('only the reply text is live while other tools, speech, files and choices stay hidden', () => {
    const r = rig()
    r.root({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    r.root({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I will answer now.' } })
    r.root({ type: 'content_block_stop', index: 0 })
    r.start(1, 'Bash', 'toolu_bash')
    r.delta(1, '{"thread_id":"general","text":"echo hi"}')
    const message = { content: [{ type: 'text', text: 'Plain words' }] }
    r.live.onMessage({ type: 'assistant', parent_tool_use_id: null, message })
    expect(existsSync(replies.liveReplyPath(r.h))).toBe(false)
    r.start(2)
    r.delta(
      2,
      '{"voice_text":"Spoken version","files":["/a/b.txt"],"choices":["Yes","No"],"thread_id":"general","text":"Only this',
    )
    expect(r.file()?.text).toBe('Only this')
    r.delta(2, '"}')
    expect(JSON.stringify(r.file())).not.toMatch(/Spoken version|b\.txt|Yes|I will answer|Plain words|echo hi/)
  })
})
