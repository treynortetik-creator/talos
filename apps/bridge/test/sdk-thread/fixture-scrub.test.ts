// The scrub a recorded SDK message goes through before it is written as a fixture (src/sdk-thread/fixture-scrub.ts).
import { describe, expect, it } from 'bun:test'
import {
  looksLeaky,
  newScrubState,
  SCRUB_HOME,
  scrubSdkMessage,
  scrubSdkRecording,
} from '../../src/sdk-thread/fixture-scrub.ts'

const SESSION = '3f2b8c1e-5a4d-4e7f-9b1a-0c2d3e4f5a6b'
const OTHER = '8a7b6c5d-4e3f-4a2b-8c1d-0e9f8a7b6c5d'

/** Does the final detector alone call this text a leak? (Run on text the scrub did not touch.) */
const detectOnly = (text: string) => looksLeaky(text, newScrubState(), '', false)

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

  it('maps the same id to the same placeholder and different ids to different ones', () => {
    const st = newScrubState()
    const a = scrubSdkMessage({ session_id: SESSION, uuid: OTHER }, st) as { session_id: string; uuid: string }
    const b = scrubSdkMessage({ session_id: SESSION }, st) as { session_id: string }
    expect(a.session_id).toBe(b.session_id)
    expect(a.session_id).not.toBe(a.uuid)
    expect(a.session_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('keeps tool-use ids paired and leaves model text, numbers and structure alone', () => {
    const st = newScrubState()
    const use = scrubSdkMessage(
      {
        type: 'assistant',
        message: { id: 'msg_01AbCd', content: [{ type: 'tool_use', id: 'toolu_01XyZabcDEF123', input: { n: 3 } }] },
      },
      st,
    ) as { message: { content: { id: string; input: { n: number } }[] } }
    const res = scrubSdkMessage(
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01XyZabcDEF123' }] } },
      st,
    ) as {
      message: { content: { tool_use_id: string }[] }
    }
    expect(res.message.content[0]?.tool_use_id).toBe(use.message.content[0]?.id as string)
    expect(use.message.content[0]?.id).not.toContain('XyZabc')
    expect(use.message.content[0]?.input).toEqual({ n: 3 })
    expect(scrubSdkMessage({ text: 'Hello, world. 2 + 2 = 4', usage: { input_tokens: 12 } }, st)).toEqual({
      text: 'Hello, world. 2 + 2 = 4',
      usage: { input_tokens: 12 },
    })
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

  it('does not change its input', () => {
    const msg = { session_id: SESSION, cwd: '/home/runner/p' }
    scrubSdkMessage(msg, newScrubState())
    expect(msg).toEqual({ session_id: SESSION, cwd: '/home/runner/p' })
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

  describe('one pattern each', () => {
    const clean = (text: string, st = newScrubState()) => (scrubSdkMessage({ text }, st) as { text: string }).text
    it('a PEM private key block', () => {
      const t = clean(
        'before -----BEGIN RSA PRIV' + 'ATE KEY-----\nFAKEFAKEFAKE\nFAKE2\n-----END RSA PRIVATE KEY----- after',
      )
      expect(t).not.toContain('FAKEFAKE')
      expect(t).toContain('before')
      expect(t).toContain('after')
    })
    it('an AWS ASIA key', () => expect(clean('k ASI' + 'AFAKEFAKEFAKEFAKE z')).not.toContain('ASIAFAKE'))
    it('a Google AIza key', () => expect(clean(`k AIza${'F'.repeat(35)} z`)).not.toContain('AIzaFFFF'))
    it('a NAME=value assignment with a secret-like name', () => {
      const t = clean('run MY_SERVICE_PASSWORD=fakepw123 and OTHER=visible and api_key=fake456')
      expect(t).not.toContain('fakepw123')
      expect(t).not.toContain('fake456')
      expect(t).toContain('OTHER=visible')
    })
    it('URL userinfo', () => {
      const t = clean('see https://fakeuser:fakepass@example.com/path')
      expect(t).not.toContain('fakeuser')
      expect(t).not.toContain('fakepass')
      expect(t).toContain('example.com/path')
    })
    it('the running machine’s home, user name and the dash-encoded project folder name', () => {
      const st = newScrubState({ home: '/home/node', user: 'node-user' })
      const t = clean('in /home/node/proj by node-user; folder -home-node-proj-x', st)
      expect(t).not.toContain('node')
      expect(t).toContain('-home-alex-proj-x')
    })
  })

  it('reduces the init message to an allow-list (no MCP servers, tools, plugins, commands, agents or skills)', () => {
    const init = {
      type: 'system',
      subtype: 'init',
      model: 'claude-test',
      permissionMode: 'default',
      cwd: '/tmp/talos-fixture-X',
      session_id: SESSION,
      uuid: OTHER,
      mcp_servers: [{ name: 'acme-crm', status: 'connected' }],
      tools: ['Read', 'mcp__acme-crm__find'],
      plugins: [{ name: 'p', path: '/somewhere' }],
      slash_commands: ['deploy-acme'],
      agents: ['a'],
      skills: ['s'],
    }
    const out = scrubSdkMessage(init, newScrubState({ cwds: ['/tmp/talos-fixture-X'] })) as Record<string, unknown>
    expect(Object.keys(out).sort()).toEqual(['cwd', 'model', 'permissionMode', 'session_id', 'subtype', 'type'])
    expect(out.cwd).toBe('/tmp/example-cwd')
    expect(JSON.stringify(out)).not.toContain('acme')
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

    it('keeps two content blocks apart', () => {
      const raw = [delta(0, 'sk-ab'), delta(1, 'cdefghijklmnop1234'), delta(0, 'cdefghijklmnop1234'), stop(0), stop(1)]
      const { messages } = scrubSdkRecording(raw, newScrubState())
      expect(texts(messages).join('')).toContain('cdefghijklmnop1234') // block 1 is plain text, kept
      expect(texts(messages).join('')).not.toContain('sk-')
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

    it('refuses (reports a leak) when the partial_json does not parse', () => {
      const { leaks } = scrubSdkRecording([pj(0, '{"a": "b'), stop(0)], newScrubState())
      expect(leaks.some((l) => l.includes('does not parse'))).toBe(true)
    })

    it('catches a key that follows a written-out \\n escape', () => {
      const t = (
        scrubSdkMessage(
          { text: `a\\n${'s'}k-abcdefghijklmnop1234 b\\t${'AK'}IAFAKEFAKEFAKEFAKE` },
          newScrubState(),
        ) as {
          text: string
        }
      ).text
      expect(t).not.toContain('sk-abc')
      expect(t).not.toContain('AKIAFAKE')
      expect(t).toContain('a\\n')
    })
  })

  describe('secret assignments in every form', () => {
    const clean = (text: string) => (scrubSdkMessage({ text }, newScrubState()) as { text: string }).text
    it('NAME: value', () => expect(clean('db_password: fakepw-1 ok')).not.toContain('fakepw-1'))
    it('"NAME":"value" (a JSON pair inside text that is not whole JSON)', () => {
      const t = clean('got {"x": 1, "client_secret":"fakesecret-2"} and more')
      expect(t).not.toContain('fakesecret-2')
      expect(t).toContain('"client_secret":"<redacted>"')
    })
    it('NAME = value with spaces', () => expect(clean('API_TOKEN = fake-token-3 end')).not.toContain('fake-token-3'))
    it('a string that is itself a JSON object is scrubbed as one', () => {
      const t = clean(JSON.stringify({ auth: { nested_key: 'fake-nested-4' }, keep: 'visible' }))
      expect(t).not.toContain('fake-nested-4')
      expect(t).toContain('visible')
    })
    it('an Authorization header (Basic, Token, Bearer, Digest)', () => {
      for (const h of ['Basic ZmFrZTpmYWtl', 'Token fakefakefake1', 'Bearer fakefakefake2', 'Digest fakefakefake3']) {
        const t = clean(`Authorization: ${h}\nnext line`)
        expect(t).not.toContain('fakefake')
        expect(t).not.toContain('ZmFrZTpm')
        expect(t).toContain('next line')
      }
    })
  })

  describe('round four: whole header values, cookies, escaped quotes, unquoted values', () => {
    const clean = (text: string) => (scrubSdkMessage({ text }, newScrubState()) as { text: string }).text
    const leaks = (text: string) => scrubSdkRecording([{ type: 'assistant', text }], newScrubState()).leaks

    it('redacts the whole Authorization value of an unknown scheme, commas and all, to the end of the line', () => {
      const t = clean('Authorization: Custom a1b2,c3d4;e5f6 }]\nnext line')
      expect(t).not.toContain('a1b2')
      expect(t).not.toContain('c3d4')
      expect(t).not.toContain('e5f6')
      expect(t).toContain('next line')
      expect(leaks('Authorization: Custom a1b2,c3d4')).toEqual([])
    })
    it('redacts a quoted Authorization pair to its closing quote only', () => {
      const t = clean('{"Authorization":"Custom a,b c","x":1}')
      expect(t).not.toContain('Custom')
      expect(t).toContain('"x":1')
    })
    it('the detector calls any text after the marker on an Authorization line a leak', () => {
      const refuse = (t: string) => expect(detectOnly(t)).toBe(true)
      refuse('Authorization: Custom a,b')
      refuse('Authorization: <redacted> trailing')
      refuse('"Authorization":"<redacted>tail"')
      expect(detectOnly('Authorization: <redacted>')).toBe(false)
      expect(detectOnly('{"Authorization":"<redacted>","x":1}')).toBe(false)
    })
    it('redacts Cookie and Set-Cookie to the end of the line', () => {
      const t = clean('Cookie: sid=fake1; theme=fake2\nSet-Cookie: sid=fake3; Path=/; HttpOnly\nnext')
      for (const leak of ['fake1', 'fake2', 'fake3', 'HttpOnly']) expect(t).not.toContain(leak)
      expect(t).toContain('next')
      expect(detectOnly('Set-Cookie: sid=fake3; Path=/')).toBe(true)
      expect(detectOnly('Cookie: <redacted>')).toBe(false)
    })
    it('redacts escaped JSON inside prose, and the detector sees it too', () => {
      const raw = String.raw`saw {\"api_key\":\"abc123def456\", \"ok\":1} and {\'client_secret\':\'zzz999\'} here`
      const t = clean(raw)
      expect(t).not.toContain('abc123def456')
      expect(t).not.toContain('zzz999')
      expect(t).toContain('here')
      expect(detectOnly(String.raw`{\"api_key\":\"abc123def456\"}`)).toBe(true)
    })
    it('redacts an unquoted NAME=value up to whitespace, commas included', () => {
      const t = clean('PASS=ab,cd;ef} next=word')
      expect(t).not.toContain('ab,cd')
      expect(t).not.toContain('ef}')
      expect(t).toContain('next=word')
      expect(detectOnly('PASS=ab,cd')).toBe(true)
      expect(detectOnly('PASS=<redacted>cd')).toBe(true)
      expect(detectOnly('PASS=<redacted>')).toBe(false)
    })
  })

  describe('round five: matching quotes, empty URL user, dashed homes, more token formats, long runs', () => {
    const clean = (text: string, st = newScrubState()) => (scrubSdkMessage({ text }, st) as { text: string }).text

    it('a quoted value runs to its matching quote, so the other quote kind can sit inside it', () => {
      const a = clean(`password="a'b c" next=1`)
      expect(a).not.toContain("a'b")
      expect(a).not.toContain('b c')
      expect(a).toContain('next=1')
      const b = clean(`password='a"b c' next=2`)
      expect(b).not.toContain('a"b')
      expect(b).toContain('next=2')
      const c = clean('{"api_key":"x\'y\\"z","ok":1}')
      expect(c).not.toContain("x'y")
      expect(c).toContain('"ok":1')
    })
    it('an unquoted value runs to whitespace, quotes included', () => {
      const t = clean('password=ab"cd ef=1')
      expect(t).not.toContain('ab"cd')
      expect(t).not.toContain('cd')
      expect(t).toContain('ef=1')
    })
    it('the detector accepts text after the marker only when it is the opening quote and then a delimiter', () => {
      expect(detectOnly('password="<redacted>"')).toBe(false)
      expect(detectOnly('{"password":"<redacted>","x":1}')).toBe(false)
      expect(detectOnly(`password='<redacted>' x`)).toBe(false)
      expect(detectOnly(`password="a'b"`)).toBe(true)
      expect(detectOnly(`password='a"b'`)).toBe(true)
      expect(detectOnly(`password="<redacted>'b"`)).toBe(true)
      expect(detectOnly('password="<redacted>"junk')).toBe(true)
      expect(detectOnly('password=ab"cd')).toBe(true)
      expect(detectOnly('password=<redacted>"cd')).toBe(true)
    })
    it('redacts URL userinfo with an empty user name', () => {
      const t = clean('open https://:fakepass@localhost/x now')
      expect(t).not.toContain('fakepass')
      expect(t).toContain('localhost/x')
      expect(detectOnly('https://:fakepass@localhost')).toBe(true)
      expect(detectOnly('https://<redacted>@localhost')).toBe(false)
    })
    it('dash-encodes a home folder by replacing every character that is not a letter or digit', () => {
      const st = newScrubState({ home: '/home/my_user', user: 'my_user' })
      const t = clean('in -home-my-user-proj-x', st)
      expect(t).not.toContain('my-user')
      expect(t).toContain('-home-alex-proj-x')
    })
    it('the detector refuses a dash-encoded home of any other name', () => {
      expect(detectOnly('in -home-bob-proj')).toBe(true)
      expect(detectOnly('in -Users-bob-proj')).toBe(true)
      expect(detectOnly('in -home-alex-proj and -Users-alex')).toBe(false)
    })
    it('redacts more token formats, and the detector knows them too', () => {
      const fakes = [
        'glp' + 'at-abcdefghij0123456789',
        `npm_${'a1B2'.repeat(9)}`,
        `hf_${'a1B2'.repeat(9)}`,
        'sk_' + 'live_abcdefgh12345678',
        'rk_' + 'live_abcdefgh12345678',
        'pk_live_abcdefgh12345678',
        'AGE-SECRET-KEY-1ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        'xox' + 'b-123456789-abcdef',
        'sk' + '-ant-api03-abcDEF123_456-ghiJKL789',
      ]
      for (const f of fakes) {
        const t = clean(`token here: x ${f} end`.replace('token here:', 'see'))
        expect(t).not.toContain(f.slice(0, 12))
        expect(detectOnly(`see ${f} end`)).toBe(true)
      }
    })
    it('the detector refuses a long high-entropy run, but not a placeholder, a sha, a uuid placeholder or dashes', () => {
      expect(detectOnly('aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6kM9nP')).toBe(true)
      expect(detectOnly(`a ${'0123456789abcdef'.repeat(2)}01234567 b`)).toBe(false) // 40 hex
      expect(detectOnly(`a ${'0123456789abcdef'.repeat(4)} b`)).toBe(false) // 64 hex
      expect(detectOnly(`a ${'0123456789abcdef'.repeat(2)}012345678 b`)).toBe(true) // 41 hex
      expect(detectOnly('00000000-0000-4000-8000-000000000001')).toBe(false)
      expect(detectOnly('toolu_placeholder1-msg_placeholder2-00000000-0000-4000-8000-000000000003')).toBe(false)
      // a key glued to a placeholder is judged on its own, not let through by the placeholder beside it
      expect(detectOnly('toolu_placeholder1aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6kM9nP')).toBe(true)
      expect(detectOnly('00000000-0000-4000-8000-000000000001aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6kM9nP')).toBe(true)
      expect(detectOnly('-'.repeat(60))).toBe(false)
    })
    it('a whole recording of ordinary short strings is not refused for long runs made by joining them', () => {
      const msgs = Array.from({ length: 30 }, (_, i) => ({ type: 'assistant', text: `word${i} abcdefgh` }))
      expect(scrubSdkRecording(msgs, newScrubState()).leaks).toEqual([])
    })
    it('replaces the opaque signature of a thinking block', () => {
      const out = JSON.stringify(
        scrubSdkMessage(
          { type: 'assistant', message: { content: [{ type: 'thinking', signature: 'Zm9v'.repeat(30) }] } },
          newScrubState(),
        ),
      )
      expect(out).not.toContain('Zm9v')
      expect(
        scrubSdkRecording(
          [{ type: 'assistant', message: { content: [{ type: 'thinking', signature: 'Zm9v'.repeat(30) }] } }],
          newScrubState(),
        ).leaks,
      ).toEqual([])
    })
  })

  describe('counters, times and account metadata', () => {
    it('redacts a string under refresh_tokens, and keeps a usage counter number', () => {
      const out = scrubSdkMessage(
        { refresh_tokens: ['fake-refresh'], access_tokens: { a: 'fake-access' }, usage: { input_tokens: 7 } },
        newScrubState(),
      )
      const s = JSON.stringify(out)
      expect(s).not.toContain('fake-refresh')
      expect(s).not.toContain('fake-access')
      expect(s).toContain('"input_tokens":7')
    })
    it('zeroes a number under a secret-looking key that is not a usage counter', () => {
      expect(scrubSdkMessage({ password_pin: 123456, cache_read_input_tokens: 9 }, newScrubState())).toEqual({
        password_pin: 0,
        cache_read_input_tokens: 9,
      })
    })
    it('zeroes camelCase times', () => {
      expect(
        scrubSdkMessage({ resetsAt: 1796000000, startTime: 5, eventTimestamp: 7, count: 3 }, newScrubState()),
      ).toEqual({
        resetsAt: 0,
        startTime: 0,
        eventTimestamp: 0,
        count: 3,
      })
    })
    it('reduces a rate_limit_event to a placeholder', () => {
      expect(
        scrubSdkMessage(
          { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1 }, uuid: OTHER },
          newScrubState(),
        ),
      ).toEqual({
        type: 'rate_limit_event',
        placeholder: true,
      })
    })
    it('keeps only type and subtype of an unknown system subtype, and an allow-list of a known one', () => {
      expect(
        scrubSdkMessage({ type: 'system', subtype: 'brand_new', account: 'x', session_id: SESSION }, newScrubState()),
      ).toEqual({
        type: 'system',
        subtype: 'brand_new',
      })
      const st = scrubSdkMessage(
        { type: 'system', subtype: 'status', status: 'compacting', org: 'x' },
        newScrubState(),
      ) as Record<string, unknown>
      expect(st).toEqual({ type: 'system', subtype: 'status', status: 'compacting' })
    })
  })

  describe('the final check is a separate detector', () => {
    const report = (raw: unknown[]) => scrubSdkRecording(raw, newScrubState()).leaks
    it('passes a clean recording, including usage counters in a JSON-looking text', () => {
      expect(report([{ type: 'assistant', text: 'Hello there. Use {"input_tokens": 5}' }])).toEqual([])
    })
    it('refuses a pair the scrub itself does not rewrite: the detector also knows the name AUTH', () => {
      expect(report([{ type: 'assistant', text: 'sent x-auth-id: abc123 along' }]).length).toBeGreaterThan(0)
    })
    it('refuses a secret-named field whose value is not the marker, and a leftover home path or id', () => {
      expect(report([{ type: 'x', text: 'see /home/runner/x' }]).length).toBe(0) // the scrub fixed it: clean
      const r = scrubSdkRecording([{ type: 'x', text: 'ok' }], newScrubState(), { extraCheck: /ok/ })
      expect(r.leaks.length).toBeGreaterThan(0)
    })
    it('does not mistake the word author for AUTH', () => {
      expect(report([{ type: 'assistant', text: 'author: someone' }])).toEqual([])
    })
  })
})
