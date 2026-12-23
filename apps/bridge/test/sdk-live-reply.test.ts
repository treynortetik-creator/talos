// The supervisor's side of "read the reply while it is written" (sdk-thread/live-reply.ts, #1720): a tolerant reader for the `reply` tool's
// input as it arrives in pieces, and the file the bridge watches. The text the owner reads is the tool call's `text`, not Claude's own words.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LIVE_REPLY_EVERY_MS,
  LiveReply,
  liveReplyPath,
  readLiveReply,
  readReplyInput,
} from '../src/sdk-thread/live-reply.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const home = () => {
  const h = mkdtempSync(join(tmpdir(), 'live-reply-'))
  homes.push(h)
  return h
}

const TEXT = 'Line one "quoted"\nTab\there, back\\slash, caf\u00e9, and an emoji \u{1F600} at the end.'
const full = JSON.stringify({ text: TEXT, thread_id: 'general' })

describe('readReplyInput: the text so far', () => {
  test('grows character by character, never shows half an escape, and ends equal to the real text', () => {
    let last = ''
    for (let n = 0; n <= full.length; n++) {
      const got = readReplyInput(full.slice(0, n))
      const text = got.text ?? ''
      expect(TEXT.startsWith(text)).toBe(true) // always a true start of the final text
      expect(text.length).toBeGreaterThanOrEqual(last.length) // never shrinks
      expect(text).not.toMatch(/[\ud800-\udbff]$/) // no half an emoji
      last = text
    }
    expect(last).toBe(TEXT)
  })
})

/** Drives a LiveReply with a clock and a timer the test moves by hand. */
function rig() {
  const h = home()
  let now = 1_000_000
  const timers: Array<{ at: number; fn: () => void }> = []
  const live = new LiveReply({
    home: h,
    now: () => now,
    later: (fn, ms) => {
      const t = { at: now + ms, fn }
      timers.push(t)
      return () => timers.splice(timers.indexOf(t) >>> 0, 1)
    },
  })
  const tick = (ms: number) => {
    now += ms
    for (const t of timers.filter((x) => x.at <= now)) {
      timers.splice(timers.indexOf(t), 1)
      t.fn()
    }
  }
  const root = (event: unknown) => live.onMessage({ type: 'stream_event', parent_tool_use_id: null, event })
  const start = (index: number, name = 'mcp__talos-app__reply', id = 'toolu_01') =>
    root({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } })
  const delta = (index: number, partial_json: string) =>
    root({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
  return { h, live, tick, root, start, delta, file: () => readLiveReply(h) }
}

describe('LiveReply: the file the bridge watches', () => {
  test('writes thread and text so far, at most every 150 ms, and the last text equals the tool input exactly', () => {
    const r = rig()
    r.start(1)
    r.delta(1, '{"thread_id":"general","text":"Hel')
    expect(r.file()).toMatchObject({ key: 'toolu_01', thread: 'general', text: 'Hel', done: false })
    r.delta(1, 'lo wor')
    expect(r.file()?.text).toBe('Hel') // inside the 150 ms: not written yet
    r.tick(LIVE_REPLY_EVERY_MS)
    expect(r.file()?.text).toBe('Hello wor')
    r.delta(1, 'ld"}')
    r.root({ type: 'content_block_stop', index: 1 })
    expect(r.file()).toMatchObject({ text: 'Hello world', done: true }) // the end is written at once
    expect(statSync(liveReplyPath(r.h)).mode & 0o777).toBe(0o600)
  })

  test('only the text of the reply call is live: Claude’s own words, other tools, voice_text, files and choices show nothing', () => {
    const r = rig()
    r.root({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    r.root({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I will answer now.' } })
    r.root({ type: 'content_block_stop', index: 0 })
    r.start(1, 'Bash', 'toolu_bash')
    r.delta(1, '{"thread_id":"general","text":"echo hi"}')
    r.live.onMessage({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Plain words' }] },
    })
    expect(existsSync(liveReplyPath(r.h))).toBe(false)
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
