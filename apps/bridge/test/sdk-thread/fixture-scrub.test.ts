// The scrub a recorded SDK message goes through before it is written as a fixture (src/sdk-thread/fixture-scrub.ts).
import { describe, expect, it } from 'bun:test'
import { newScrubState, SCRUB_HOME, scrubSdkMessage, scrubSdkRecording } from '../../src/sdk-thread/fixture-scrub.ts'

const SESSION = '3f2b8c1e-5a4d-4e7f-9b1a-0c2d3e4f5a6b'
const OTHER = '8a7b6c5d-4e3f-4a2b-8c1d-0e9f8a7b6c5d'

describe('scrubSdkMessage', () => {
  it('replaces a home path, the temp cwd, a uuid, a session id, a request id, a time and a key, and keeps the text', () => {
    const cwd = '/tmp/talos-fixture-AbC123'
    const msg = {
      type: 'assistant',
      session_id: SESSION,
      uuid: OTHER,
      cwd,
      request_id: 'req_011CXyz123abc',
      timestamp: '2026-12-04T10:11:12.345Z',
      text: `I read ${cwd}/notes.txt and /home/runner/.claude/settings.json and /Users/user/x. Key sk${''}-ant-api03-abcDEF123_456-ghiJKL789 end. Mail dana@example.com`,
    }
    const out = JSON.stringify(scrubSdkMessage(msg, newScrubState({ cwds: [cwd] })))
    for (const leak of [
      SESSION,
      OTHER,
      cwd,
      'AbC123',
      '/home/runner',
      '/Users/user',
      'runner',
      '/Users/user',
      'dana',
      'req_011CXyz123abc',
      '2026-12-04',
      'sk-ant',
    ]) {
      expect(out).not.toContain(leak)
    }
    expect(out).toContain(`${SCRUB_HOME}/.claude/settings.json`)
    expect(out).toContain('notes.txt')
    expect(out).toContain('I read ')
  })

  describe('a whole recording', () => {
    const delta = (index: number, text: string) => ({
      type: 'stream_event',
      event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
    })
    const stop = (index: number) => ({ type: 'stream_event', event: { type: 'content_block_stop', index } })
    const texts = (ms: unknown[]) =>
      ms.flatMap((m) => {
        const d = (m as { event?: { delta?: { text?: string } } }).event?.delta
        return d?.text === undefined ? [] : [d.text]
      })

    it('cleans a secret split across two streamed deltas, and keeps the other text', () => {
      const raw = [delta(0, 'key is sk-ab'), delta(0, 'cdefghijklmnop1234 ok'), stop(0)]
      const { messages, leaks } = scrubSdkRecording(raw, newScrubState())
      expect(leaks).toEqual([])
      const joined = texts(messages).join('')
      expect(joined).not.toContain('sk-')
      expect(joined).not.toContain('cdefgh')
      expect(joined).toContain('key is ')
      expect(joined).toContain(' ok')
    })
  })
})
