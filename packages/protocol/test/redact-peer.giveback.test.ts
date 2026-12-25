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
})

describe('an environment head; a keyword is never given back', () => {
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
})

describe('cuts that touch are one cut', () => {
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
})
