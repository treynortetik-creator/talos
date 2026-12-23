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

  it('redacts values under secret-looking keys and token-shaped strings, and numeric times', () => {
    const out = scrubSdkMessage(
      {
        api_key: 'plain-looking-value',
        authorization: 'Bearer abcdef0123456789abcdef',
        note:
          'token gh' +
          'p_abcdefghijklmnopqrstuvwxyz0123456789 and xox' +
          'b-123-456-abcdef and AKI' +
          'AABCDEFGHIJKLMNOP',
        created_at: 1796000000000,
        nested: [{ password: 'hunter2' }],
      },
      newScrubState(),
    )
    const s = JSON.stringify(out)
    for (const leak of [
      'plain-looking-value',
      'abcdef0123456789abcdef',
      'ghp_',
      'xoxb',
      'AKIA',
      '1796000000000',
      'hunter2',
    ]) {
      expect(s).not.toContain(leak)
    }
  })

  it('redacts every string under a secret-looking key, however deep, in objects and arrays', () => {
    const out = JSON.stringify(
      scrubSdkMessage(
        {
          api_key: { value: 'fake-one', more: ['fake-two', { deep: 'fake-three' }] },
          tokens: ['fake-four'],
          input_tokens: 5,
        },
        newScrubState(),
      ),
    )
    for (const leak of ['fake-one', 'fake-two', 'fake-three', 'fake-four']) expect(out).not.toContain(leak)
    expect(out).toContain('"input_tokens":5')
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

    it('fails closed: a leak that survives the scrub is reported', () => {
      const st = newScrubState()
      const { leaks } = scrubSdkRecording([{ type: 'x', text: 'fine' }], st)
      expect(leaks).toEqual([])
      // a state whose literal list changes after the scrub ran stands in for a pattern the scrub missed
      const sneaky = newScrubState()
      const r = scrubSdkRecording([{ type: 'x', text: 'visible-secret-words' }], sneaky, {
        extraCheck: /visible-secret/,
      })
      expect(r.leaks).toContain('#0.text')
    })
  })

  describe('tool input as streamed JSON', () => {
    const pj = (index: number, partial_json: string) => ({
      type: 'stream_event',
      event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } },
    })
    const stop = (index: number) => ({ type: 'stream_event', event: { type: 'content_block_stop', index } })
    const jsons = (ms: unknown[]) =>
      ms.flatMap((m) => {
        const d = (m as { event?: { delta?: { partial_json?: string } } }).event?.delta
        return d?.partial_json === undefined ? [] : [d.partial_json]
      })

    it('redacts a value under an api_key field that is split across two partial_json deltas', () => {
      const raw = [pj(1, '{"command":"ls","api_key":"plain-fake'), pj(1, '-value-123"}'), stop(1)]
      const { messages, leaks } = scrubSdkRecording(raw, newScrubState())
      expect(leaks).toEqual([])
      const joined = jsons(messages).join('')
      expect(joined).not.toContain('plain-fake')
      expect(JSON.parse(joined)).toEqual({ command: 'ls', api_key: '<redacted>' })
    })
  })
})
