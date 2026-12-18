// The peer path: main's redact rules, then a few narrow give-backs, and a report of what is still cut.
// Token-shaped values are built at run time from pieces so no secret scanner sees a live credential in this file.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'
import { describePeerCuts, redactForPeer } from '../src/redact-peer.ts'

const hex = (n: number, seed = 1) =>
  Array.from({ length: n }, (_, i) => '0123456789abcdef'[(i * 7 + seed * 5 + (i >> 2)) % 16]).join('')
const AL = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789aZbYcXdWeVfUgThSiRjQkPlOmNn'
const long64 = Array.from({ length: 60 }, (_, i) => AL[(i * 13 + 1) % AL.length]).join('')
const slackReal = `${['xo', 'xb'].join('')}-${'1234567890'}12-1234567890123-aB3dE5gH7jK9mN1pQ3sT5vXz`

/** A stand-in for the shared pass that cuts exactly the given strings, to test one give-back at a time. */
const cuts =
  (...strs: string[]) =>
  (t: string): string =>
    strs.reduce((acc, s) => acc.split(s).join('[redacted]'), t)
const peer = (t: string, ...fake: string[]) => redactForPeer(t, {}, fake.length ? cuts(...fake) : redact)

describe('give-backs: each narrow form comes back in running prose', () => {
  const h40 = hex(40)
  const uuid = `${hex(8)}-${hex(4, 2)}-${hex(4, 3)}-${hex(4, 4)}-${hex(12, 5)}`
  it('a git sha after "commit" (real pass)', () => {
    const t = `see commit ${h40} for the fix`
    expect(redact(t)).not.toBe(t)
    const r = peer(t)
    expect(r.text).toBe(t)
    expect(r.cuts).toEqual([])
    expect(r.given).toBe(1)
  })
  it('a UUID after "job" (real pass)', () => {
    const t = `finished job ${uuid} just now`
    expect(redact(t)).not.toBe(t)
    expect(peer(t).text).toBe(t)
  })
  it('a UUID after "thread" or "card" comes back, and after a bare "id", "run" or "session" it does not', () => {
    expect(peer(`the run ${uuid} is idle`, uuid).text).not.toContain(uuid)
    for (const w of ['thread', 'card']) expect(peer(`the ${w} ${uuid} is idle`).text).toBe(`the ${w} ${uuid} is idle`)
    expect(peer(`use id ${uuid} for it`, uuid).text).not.toContain(uuid)
    expect(peer(`job id ${uuid} for it`, uuid).text).not.toContain(uuid)
    expect(peer(`session ${uuid} for it`, uuid).text).not.toContain(uuid)
  })
  it('a connection id (a capability) is never given back', () => {
    const t = 'sent to conn cn_8fK2aBcDeFgHiJkLmNoPqR just now'
    expect(peer(t).text).not.toContain('cn_8fK2aBcDeFgHiJkLmNoPqR')
    expect(peer(t, 'cn_8fK2aBcDeFgHiJkLmNoPqR').text).not.toContain('cn_8fK2aBcDeFgHiJkLmNoPqR')
  })
  it('a sha with no git word before it, or a secret word near it, stays cut', () => {
    expect(peer(`webhook ${h40}`).text).not.toContain(h40)
    expect(peer(`the token is rotated; commit ${h40}`).text).not.toContain(h40)
    expect(peer(`my api token is below\ncommit ${h40}`).text).not.toContain(h40)
    expect(peer(`ids\n- ${uuid}`).text).not.toContain(uuid)
  })
  it('a sha of 32 to 39 or 41 hex stays cut', () => {
    for (const n of [7, 12, 32, 36, 39, 41]) expect(peer(`commit ${hex(n)}`, hex(n)).text).not.toContain(hex(n))
  })
  it('a git word other than the narrow list does not bring a sha back', () => {
    for (const w of ['head', 'tip', 'parent', 'rev', 'revision', 'commits'])
      expect(peer(`${w} ${h40}`, h40).text).not.toContain(h40)
    for (const w of ['sha', 'merged', 'cherry-picked', 'revert', 'reverted', 'Commit'])
      expect(peer(`${w} ${h40} ok`, h40).text).toBe(`${w} ${h40} ok`)
  })
  it('64 hex (a sha256) is not a git sha: it stays cut', () => {
    const h64 = hex(64, 2)
    expect(peer(`commit ${h64}`).text).not.toContain(h64)
  })
})

describe('give-backs: the same text does not come back in a blocked context', () => {
  const otherCut = 'sk' + '-ant-abcdefghijkl'
  type Form = { name: string; lead: string; span: string }
  const formsUnderTest: Form[] = [
    { name: 'sha', lead: 'commit ', span: hex(40) },
    { name: 'uuid', lead: 'job ', span: '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f' },
  ]
  const contexts: Record<string, (b: string) => string> = {
    'double quotes': (b) => `say "${b}" now`,
    'single quotes': (b) => `say '${b}' now`,
    backticks: (b) => `run \`${b}\` now`,
    'a fenced block': (b) => `text\n\`\`\`\n${b}\n\`\`\`\n`,
    'an indented block': (b) => `text\n\n    ${b}\n`,
    'an assignment': (b) => `x = ${b}`,
    'a colon after a name': (b) => `note: ${b}`,
    'an Authorization header': (b) => `Authorization: ${b}`,
    'a Bearer line': (b) => `Bearer ${b}`,
    'a Cookie header': (b) => `Cookie: ${b}`,
    'a .env line': (b) => `NAME=${b}`,
    'an export line': (b) => `export NAME=${b}`,
    'a line under a base64 line': (b) => `${long64}\n${b}`,
    'a line with a base64 run': (b) => `${long64} ${b}`,
    'right after base64': (b) => `${long64}\n\n${b}`,
    'next to another cut': (b) => `${b} ${otherCut}`,
  }
  for (const f of formsUnderTest) {
    describe(f.name, () => {
      const prose = `${f.lead}${f.span} here`
      it('comes back in prose (so the cases below are not vacuous)', () => {
        const r = peer(prose, f.span)
        expect(r.text).toBe(prose)
      })
      for (const [cname, wrap] of Object.entries(contexts)) {
        it(`stays cut in ${cname}`, () => {
          const t = wrap(`${f.lead}${f.span}`)
          const r = peer(t, f.span, otherCut)
          expect(r.text, t).not.toContain(f.span)
          expect(r.cuts.length).toBeGreaterThan(0)
        })
      }
    })
  }
})

describe('a flag value and a punctuation gap block too', () => {
  it('a value after a --flag stays cut', () => {
    for (const [t, span] of [[`run --commit ${hex(40)} now`, hex(40)]] as const)
      expect(peer(t, span).text, t).not.toContain(span)
  })
  it('a cut with only punctuation between it and another cut stays cut', () => {
    const t = `commit ${hex(40)}, sk${'-'}ant-abcdefghijkl`
    expect(peer(t, hex(40), 'sk' + '-ant-abcdefghijkl').text).not.toContain(hex(40))
    const u = `commit ${hex(40)} and sk${'-'}ant-abcdefghijkl`
    expect(peer(u, hex(40), 'sk' + '-ant-abcdefghijkl').text).toContain(hex(40))
  })
})

describe('a secret name and a placeholder are no longer given back: the text is the shared pass, exactly', () => {
  it.each([
    'it needs SLACK_BOT_TOKEN_FOR_THE_DEPLOY_WORKER set',
    'set `SLACK_BOT_TOKEN_FOR_THE_DEPLOY_WORKER` before you start',
    'Needs a bot token (xox' + 'b-xxxxxxxxxx) set up',
    'Needs `xox' + 'b-xxxxxxxxxx` in the env',
  ])('%s', (t) => {
    expect(redact(t)).not.toBe(t)
    expect(peer(t).text).toBe(redact(t))
    expect(peer(t).given).toBe(0)
  })
  it('a short name is cut by a stand-in pass and stays cut', () => {
    expect(peer('it needs SLACK_BOT_TOKEN set', 'SLACK_BOT_TOKEN').text).toBe('it needs [redacted] set')
    expect(peer('use xoxb-... here', 'xoxb-...').text).toBe('use [redacted] here')
  })
})

describe('the sender report', () => {
  it('lists each cut as line and kind, with the cut text nowhere in it', () => {
    const secret = 'abcd1234efgh5678ijkl9012'
    const text = ['hello', 'ok', `use API_TOKEN=${secret} here`, 'fine', 'fine', 'fine', `blob ${long64}`, 'end'].join(
      '\n',
    )
    const r = peer(text)
    const report = describePeerCuts(r.cuts)
    expect(report).toContain('2 items redacted: line 3 (token), line 7 (long base64).')
    expect(report).toContain('Rephrase without them if they')
    expect(report).not.toContain(secret)
    expect(report).not.toContain(long64.slice(0, 20))
    expect(r.text).not.toContain(secret)
  })
  it('says nothing when nothing is cut, and counts a line cut in several places once per line', () => {
    expect(describePeerCuts([])).toBe('')
    const r = peer(`${'a/'.repeat(0)}${long64}/${long64}`)
    expect(describePeerCuts(r.cuts)).toBe(
      "1 item redacted: line 1 (long base64). Rephrase without them if they aren't secrets, or send them another way.",
    )
    expect(r.text).toBe('[redacted]')
  })
  it('a kind for an API key, a header and a password', () => {
    const t = `x ${slackReal} y\nAuthorization: Bearer abcdef\npassword: hunter2`
    const r = peer(t)
    expect(r.cuts.map((c) => `${c.line}:${c.kind}`)).toEqual(['1:API key', '2:auth header', '3:password'])
  })
  it('a message that already holds the mark text is cut as before, with no give-backs and no line', () => {
    const t = `see [redacted] and token=${long64}`
    const r = peer(t)
    expect(r.text).not.toContain(long64)
    expect(r.given).toBe(0)
  })
})

/** The shared pass's text with touching cuts as one (the only change the peer path makes to a cut). */
const joined = (t: string) => t.replace(/\[redacted\](?:[\s/+=\-_.,:;]*\[redacted\])+/g, '[redacted]')

describe('regression: the shared pass is what runs', () => {
  it('everything the shared pass cuts and no give-back covers is cut the same', () => {
    for (const t of [
      `API_TOKEN=abcd1234efgh5678ijkl9012`,
      `curl -u bob:hunter22 https://x.example`,
      `Authorization: Basic dXNlcjpwYXNz`,
      `talos-link:relay.example.com/cn_8fK2aBcDeFgHiJkLmNoPqR/${'A'.repeat(43)}`,
    ])
      expect(peer(t).text, t).toBe(joined(redact(t)))
  })
  it('home folders are shown as ~ the same way', () => {
    const o = { userHome: '/home/alex' }
    expect(redactForPeer('open /home/alex/x.txt', o).text).toBe(redact('open /home/alex/x.txt', o))
  })
})

describe('every give-back earns its place: a harmless message the shared pass cuts today comes back whole', () => {
  const h40 = hex(40)
  const uuid = `${hex(8)}-${hex(4, 2)}-${hex(4, 3)}-${hex(4, 4)}-${hex(12, 5)}`
  it.each([
    ['sha after commit', `see commit ${h40} for the fix`],
    ['sha after merged', `merged ${h40} into main`],
    ['uuid after job', `finished job ${uuid} just now`],
    ['uuid after thread', `thread ${uuid} is idle`],
    ['uuid after card', `card ${uuid} is done`],
    ['environment head', '    token = os.environ.get("SLACK_BOT_TOKEN")'],
  ])('%s', (_n, msg) => {
    expect(redact(msg)).toContain('[redacted]')
    const r = redactForPeer(msg)
    expect(r.text).toBe(msg)
    expect(r.cuts).toEqual([])
    expect(r.given).toBe(1)
  })
})

describe('an environment head; a keyword is never given back', () => {
  it.each(['os.environ.get(', 'os.getenv(', 'os.environ[', 'process.env.', 'ENV['])(
    '%s comes back when it is the whole cut',
    (h) => {
      const t = `token = ${h}"X_TOKEN")`
      expect(peer(t, h).text).toBe(t)
      expect(peer(t, h).given).toBe(1)
    },
  )
  it('a head with more in the cut, or glued to a word, or next to another cut, stays cut', () => {
    expect(peer('token = os.environ.get("A")', 'os.environ.get("A")').text).toBe('token = [redacted]')
    expect(peer('token = xos.environ.get("A")', 'os.environ.get(').text).toBe('token = x[redacted]"A")')
    expect(
      peer('token = os.environ.get(sk' + '-ant-abcdefghijkl)', 'os.environ.get(', 'sk' + '-ant-abcdefghijkl').text,
    ).toBe('token = [redacted])')
    expect(
      peer('x = os.environ.get("sk' + '-ant-abcdefghijkl")', 'os.environ.get(', 'sk' + '-ant-abcdefghijkl').given,
    ).toBe(0)
  })
  it.each(['raise', 'return', 'None', 'pass', 'True', 'False'])('%s stays cut even under a block opener', (w) => {
    for (const t of [`if x:\n    ${w} y`, `else: ${w}`, `def f(a):\n  ${w}`]) {
      expect(peer(t, w).text, t).toBe(t.replace(w, '[redacted]'))
    }
  })
  it('a keyword with another word, another cut on its line, or no opener, stays cut', () => {
    for (const t of [
      'if x:\n    foo raise',
      'x = raise',
      'password: raise',
      'raise',
      'if x:\n\n    raise',
      'if x == "a": raise',
      'if x:\n    raise = 1',
      'if x: y = raise',
      '{"a": raise}',
    ])
      expect(peer(t, 'raise').text, t).toBe(t.replace('raise', '[redacted]'))
    expect(peer('if x:\n    return f(secretvalue12)', 'return', 'secretvalue12').text).toBe(
      'if x:\n    [redacted] f([redacted])',
    )
    expect(peer('if x:\n    return None', 'return', 'None').text).toBe('if x:\n    [redacted]')
    expect(peer('if x:\n    raise Y(abcdefgh)', 'raise', 'abcdefgh').given).toBe(0)
  })
})

describe('cuts that touch are one cut', () => {
  it('two cuts with only separators between become one mark and one report line', () => {
    const t = 'a sk' + '-ant-abcdefghijkl, / ghp_abcdEFGH1234 b'
    const r = peer(t, 'sk' + '-ant-abcdefghijkl', 'ghp_abcdEFGH1234')
    expect(r.text).toBe('a [redacted] b')
    expect(r.cuts).toHaveLength(1)
  })
  it('the merged region covers both ends and nothing main cut is shown again', () => {
    const t = `x ${slackReal}-${slackReal} y\n${long64}/${long64}\nz`
    const m = redact(t)
    const r = peer(t)
    // every character of the input that main left out is left out here too
    for (const piece of t.split(/\s/)) if (piece.length > 20) expect(r.text).not.toContain(piece.slice(0, 20))
    expect(r.text.length).toBeLessThanOrEqual(m.length)
    expect(r.text.startsWith('x [redacted] y')).toBe(true)
    expect(r.cuts.map((c) => c.line)).toEqual([1, 2])
  })
  it('merging a cut with its neighbour never leaves a character of either in the text', () => {
    for (const gap of ['.-.', '/mid/', '=', '']) {
      const t = `k sk${'-'}ant-abcdefghijkl${gap}ghp_abcdEFGH1234 e`
      const r = peer(t, 'sk' + '-ant-abcdefghijkl', 'ghp_abcdEFGH1234')
      expect(r.text, t).toBe('k [redacted] e')
    }
    // a gap with a letter that is not base64 (a dot between words) is not merged
    expect(
      peer('k sk' + '-ant-abcdefghijkl.mid.ghp_abcdEFGH1234 e', 'sk' + '-ant-abcdefghijkl', 'ghp_abcdEFGH1234').text,
    ).toBe('k [redacted].mid.[redacted] e')
  })
  it('cuts with words between them are separate cuts', () => {
    const r = peer('sk' + '-ant-abcdefghijkl and ghp_abcdEFGH1234', 'sk' + '-ant-abcdefghijkl', 'ghp_abcdEFGH1234')
    expect(r.text).toBe('[redacted] and [redacted]')
    expect(r.cuts).toHaveLength(2)
  })
})

describe('an Authorization header', () => {
  const placeholders = [
    '"Authorization": "Bearer <TOKEN>"',
    'Authorization: Bearer <TOKEN>',
    '-H "Authorization: Bearer <TOKEN>"',
  ]
  it.each(placeholders)('main cuts %s even with a placeholder, and the peer path adds nothing back', (t) => {
    expect(redact(t)).not.toBe(t)
    expect(peer(t).text).not.toContain('TOKEN')
    expect(peer(t).given).toBe(0)
  })
  it('the sender is told to describe the header in words', () => {
    for (const t of placeholders) {
      const report = describePeerCuts(peer(t).cuts)
      expect(report, t).toContain('line 1 (auth header)')
      expect(report, t).toContain(
        'An Authorization header is always cut, even with a placeholder in it: describe it in words',
      )
    }
    expect(describePeerCuts(peer('token=abcd1234efgh5678ijkl9012').cuts)).not.toContain('Authorization')
  })
})

describe("the owner's two messages", () => {
  const fixture = Buffer.from(Array.from({ length: 1785 }, (_, i) => (i * 131 + (i >> 3) * 17) % 256)).toString(
    'base64',
  )
  const sha = hex(64)
  const msg1 = `Here is the tmux pane fixture for the parser test (base64, 1785 bytes):\n${fixture}\nsha256 ${sha}\nPlease run it against the new splitter.\n`
  const script = [
    '#!/usr/bin/env python3',
    '"""Post a note to Slack. Needs a bot token (xoxb-...) in SLACK_BOT_TOKEN."""',
    'import os, requests',
    '',
    'def tok():',
    '    return os.environ["SLACK_BOT_TOKEN"]',
    '',
    'def post(channel, text):',
    '    token = os.environ.get("SLACK_BOT_TOKEN")',
    '    if not token:',
    '        raise SystemExit("set SLACK_BOT_TOKEN first")',
    '    url = "https://slack.com/api/chat.postMessage"',
    '    h = {"Authorization": "Bearer " + tok(), "Content-Type": "application/json"}',
    '    body = {"channel": channel, "text": text}',
    '    return requests.post(url, headers={"Authorization": "Bearer " + tok()}, json=body)',
    '',
  ].join('\n')

  it('message 1: one cut on line 2 for the long base64, one for the sha256, and the report says so', () => {
    expect(fixture.length).toBe(2380)
    const r = peer(msg1)
    const lines = r.text.split('\n')
    expect(lines[0]).toBe('Here is the tmux pane fixture for the parser test (base64, 1785 bytes):')
    expect(lines[1]).toMatch(/^\[redacted\]/)
    expect(lines[1]?.split('[redacted]').length).toBe(2)
    expect(lines[1]).not.toContain(fixture.slice(100, 140))
    expect(lines.slice(2)).toEqual(['sha256 [redacted]', 'Please run it against the new splitter.', ''])
    expect(r.text).not.toContain(sha)
    expect(r.cuts.map((c) => `${c.line}:${c.kind}`)).toEqual(['2:long base64', '3:long base64'])
    const report = describePeerCuts(r.cuts)
    expect(report).toBe(
      "2 items redacted: line 2 (long base64), line 3 (long base64). Rephrase without them if they aren't secrets, or send them another way.",
    )
    expect(report).not.toContain(sha)
  })
  it('message 2: the raise line and the two Authorization lines stay cut; the rest comes through', () => {
    const r = peer(script)
    expect(r.text).toBe(
      [
        '#!/usr/bin/env python3',
        '"""Post a note to Slack. Needs a bot token (xoxb-...) in SLACK_BOT_TOKEN."""',
        'import os, requests',
        '',
        'def tok():',
        '    return os.environ["SLACK_BOT_TOKEN"]',
        '',
        'def post(channel, text):',
        '    token = os.environ.get("SLACK_BOT_TOKEN")',
        '    if not token:',
        '        [redacted] SystemExit("set SLACK_BOT_TOKEN first")',
        '    url = "https://slack.com/api/chat.postMessage"',
        '    h = {"Authorization": "[redacted]"',
        '    body = {"channel": channel, "text": text}',
        '    return requests.post(url, headers={"Authorization": "[redacted]"',
        '',
      ].join('\n'),
    )
    expect(r.cuts.map((c) => `${c.line}:${c.kind}`)).toEqual(['11:token', '13:auth header', '15:auth header'])
    expect(describePeerCuts(r.cuts)).toBe(
      "3 items redacted: line 11 (token), line 13 (auth header), line 15 (auth header). Rephrase without them if they aren't secrets, or send them another way. An Authorization header is always cut, even with a placeholder in it: describe it in words instead of pasting it.",
    )
  })
})
