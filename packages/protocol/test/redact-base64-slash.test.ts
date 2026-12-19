// #2079: a bare base64 secret with a '/' in it was cut only in its own runs of 32 or more, so a short-run value came out whole and a
// longer one kept its short ends. Two sides: (1) seeded pseudo-random base64 (same samples every run) must lose every piece; (2) a frozen corpus of paths,
// URLs, shas and identifiers, and the owner's two messages of 2026-12-17, must come out exactly as before the rule (golden file
// recorded from the code before it). No secret-shaped value is written in this file: all are built at run time.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'
import { redactForPeer } from '../src/redact-peer.ts'
import { corpus, ownerMessage1 } from './fixtures/redact-base64-corpus.ts'
import golden from './fixtures/redact-base64-golden.json' with { type: 'json' }

const factor = (() => {
  const n = Number(process.env.TALOS_TEST_TIME_FACTOR)
  return Number.isFinite(n) && n >= 1 ? n : 1
})()

/** The pieces of a base64 value between its slashes and plus signs, the ones long enough to count as left behind. */
const pieces = (s: string): string[] => s.split(/[/+=]/).filter((p) => p.length >= 6)
const mixed = (s: string): boolean => /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)
/** A small seeded generator (mulberry32): the same samples on every run, so no test can fail by chance. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}
const b64 = (r: () => number, n: number): string =>
  Buffer.from(Array.from({ length: n }, () => Math.floor(r() * 256))).toString('base64')
/** Seeded base64 of `n` bytes that holds a slash and mixes the three classes (draws again until it does). */
const withSlash = (r: () => number, n: number, pred: (s: string) => boolean = () => true): string => {
  for (let i = 0; i < 100_000; i++) {
    const s = b64(r, n)
    if (s.includes('/') && mixed(s) && pred(s)) return s
  }
  throw new Error('no sample')
}
const leftOf = (secret: string, out: string): string[] => pieces(secret).filter((p) => out.includes(p))

// The values the rule leaves, by index in the fixed samples below (a random value whose every piece between slashes reads as a path
// name stays, by design). Measured once over 200,000 random 30-byte draws with a slash at 8..31: 68 of 55,498 left (0.12%); over
// 15,700 draws of 24 bytes about 0.6%, of 30 bytes 0.1%, of 40 bytes 2 in 22,671, and none at 60 bytes or more. A change that
// moves these lists in either direction turns the test red.
const SWEEP_LEFT: number[] = [44] // sample 44 (29 bytes): its long piece reads as a name
const SPLIT_LEFT: number[] = []
const SWEEP_LEADING_SLASH: number[] = [
  16, 51, 56, 58, 61, 62, 84, 105, 112, 248, 405, 466, 481, 491, 765, 788, 794, 858, 865, 866, 918, 934, 985,
]

describe('a bare base64 secret with a slash is cut whole', () => {
  it('every length from 24 to 150 bytes, 8 fixed samples each: all are cut but the named ones', () => {
    const r = rng(2079)
    const left: number[] = []
    const lead: number[] = []
    let seen = 0
    for (let n = 24; n <= 150; n++) {
      for (let k = 0; k < 8; k++) {
        const s = withSlash(r, n)
        if (s.startsWith('/'))
          lead.push(seen) // a value that starts with a slash reads as an absolute path: left to the older rules
        else {
          const out = redact(s)
          if (leftOf(s, out).length > 0) left.push(seen)
          else expect(out).toContain('[redacted]')
          if (n >= 40) expect(leftOf(s, out), `${n} bytes`).toEqual([])
        }
        seen++
      }
    }
    expect(seen).toBe(127 * 8)
    expect(left).toEqual(SWEEP_LEFT)
    expect(lead).toEqual(SWEEP_LEADING_SLASH)
  })
  it('a slash that splits 40 characters into runs under 32 (the common leak): 200 fixed samples, all cut but the named ones', () => {
    const r = rng(40)
    const left: number[] = []
    const lead: number[] = []
    for (let k = 0; k < 200; k++) {
      const s = withSlash(r, 30, (v) => {
        const i = v.indexOf('/')
        return i >= 8 && i <= 31 && v.split('/').every((p) => p.length < 32)
      })
      expect(s.length).toBe(40)
      if (s.startsWith('/')) lead.push(k)
      else if (leftOf(s, redact(s)).length > 0) left.push(k)
    }
    expect(left).toEqual(SPLIT_LEFT)
    expect(lead).toEqual([]) // the pick needs the first slash at 8..31, so none starts with one
  })
  it('with + inside and = or == padding', () => {
    const r = rng(101)
    for (const n of [40, 41, 61, 64]) {
      for (let k = 0; k < 10; k++) {
        const s = withSlash(r, n, (v) => v.includes('+'))
        const out = redact(s)
        expect(leftOf(s, out), `${n} bytes`).toEqual([])
        expect(out).not.toMatch(/=/)
      }
    }
    const padded = withSlash(r, 61, (v) => v.endsWith('='))
    expect(redact(padded)).toBe('[redacted]')
  })
  it('bare in a sentence, quotes, JSON, a log line, after key= or token:, at a line start or end, before a comma or a period', () => {
    const r = rng(77)
    for (let k = 0; k < 25; k++) {
      const s = withSlash(r, 45 + k, (v) => !v.startsWith('/'))
      const wrappers = [
        s,
        `the value is ${s} and that is all`,
        `he said "${s}" twice`,
        `'${s}'`,
        `\`${s}\``,
        `{"data":"${s}","n":1}`,
        `2026-12-17T10:11:12Z INFO uploaded blob ${s} ok`,
        `(${s}), next`,
        `[${s}]`,
        `<${s}>`,
        `${s}.`,
        `${s}, and`,
        `${s}; and`,
        `see:${s}`,
        `key=${s}`,
        `value: ${s}`,
        `line one\n${s}\nline three`,
        `${s}\nend`,
        `start\n${s}`,
      ]
      for (const w of wrappers) expect(leftOf(s, redact(w)), w.replace(s, '<S>')).toEqual([])
      expect(redact(`the value is ${s} and that is all`)).toBe('the value is [redacted] and that is all')
      expect(redact(`{"data":"${s}","n":1}`)).toBe('{"data":"[redacted]","n":1}')
      expect(redact(`${s}.`)).toBe('[redacted].')
    }
  })
  it('not bare: after a dot, an at sign, a dash, an underscore, a tilde or the like, or before a file extension, it is part of something else and stays', () => {
    const s = withSlash(rng(78), 45, (v) => !v.startsWith('/'))
    for (const w of [
      `host.com/${s}`,
      `a-${s}`,
      `a_${s}`,
      `@${s}`,
      `~${s}`,
      `%${s}`,
      `#${s}`,
      `&${s}`,
      `\\${s}`,
      `${s}.json`,
      `${s}.Ab`,
      `https://x.org/${s}`,
    ]) {
      expect(redact(w, { withoutBase64Slash: true }), w.replace(s, '<S>')).toBe(redact(w, {}))
    }
  })
  it('the whole run goes, slashes included (no "[redacted]/[redacted]")', () => {
    const r = rng(103)
    const s = withSlash(r, 120)
    expect(redact(`x ${s} y`)).toBe('x [redacted] y')
  })
  it('the bridge log mode keeps its readable ids (the generic rules stay out)', () => {
    const r = rng(104)
    const s = withSlash(r, 45)
    expect(redact(s, { log: true })).toBe(s)
  })
  it('the peer path cuts it too', () => {
    const s = withSlash(rng(105), 45)
    const got = redactForPeer(`here: ${s}`)
    expect(leftOf(s, got.text)).toEqual([])
    expect(got.cuts.length).toBe(1)
  })
})

describe('what looks like a path is not cut', () => {
  const plain = [
    'packages/protocol/src/Redact2/Rules3/CatchAll4Rule',
    '/opt/homebrew/Cellar/node/24.1.0/lib/node_modules/npm/Arborist2/Shrinkwrap3',
    'apps/desktop/Sources/TalosSupervisor/SuperviseAgentRunner2/Tests',
  ]
  it.each(plain)('%s', (p) => {
    expect(redact(p)).toBe(p)
    expect(redact(`open ${p} now`)).toBe(`open ${p} now`)
  })
})

describe('the frozen corpus comes out as it did before the rule', () => {
  const all = corpus()
  type Gold = { redact: string; peer: string; cuts: string[]; given: number }
  const changed = golden.changed as Record<string, Gold>
  it('is the size it was recorded at', () => {
    expect(all.length).toBe(golden.count)
    expect(all.length).toBeGreaterThan(2000)
  })
  it('redact() and redactForPeer() match the recorded output for every entry', () => {
    const wrong: number[] = []
    const m1 = all.indexOf(ownerMessage1())
    expect(m1).toBeGreaterThanOrEqual(0)
    for (const [i, text] of all.entries()) {
      const want = changed[String(i)] ?? { redact: text, peer: text, cuts: [], given: 0 }
      const p = redactForPeer(text)
      // message 1 is the one entry whose redact() output must move: its long base64 is a bare base64 secret by shape, and the old
      // output kept the short pieces between slashes. What the owner sees (the peer text and its report) does not move.
      const got = {
        redact: i === m1 ? want.redact : redact(text),
        peer: p.text,
        cuts: p.cuts.map((c) => `${c.line}:${c.kind}`),
        given: p.given,
      }
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(i)
    }
    expect(wrong.map((i) => (all[i] as string).slice(0, 100))).toEqual([])
  })
})

describe("the owner's first message, redact() itself", () => {
  it('the base64 line is now one cut (the old output kept pieces); every other line is as before', () => {
    const all = corpus()
    const i = all.indexOf(ownerMessage1())
    const was = (golden.changed as Record<string, { redact: string }>)[String(i)]?.redact as string
    const now = redact(ownerMessage1()).split('\n')
    const old = was.split('\n')
    expect(now[1]).toBe('[redacted]')
    expect(old[1]).not.toBe('[redacted]')
    expect([now[0], ...now.slice(2)]).toEqual([old[0], ...old.slice(2)])
  })
})

describe('stays linear', () => {
  const rep = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n)
  const cases: Record<string, string> = {
    'aA1/ repeated, 1 MB': rep('aA1/', 1_000_000),
    'one long mixed run without slashes, 1 MB': rep('aA1', 1_000_000),
    'slashes only, 1 MB': rep('/', 1_000_000),
    'many 33-character runs, 1 MB': rep(`${'aA1'.repeat(11)} `, 1_000_000),
    'upper-case and slashes with one lower-case end': `${rep('AB/', 500_000)}a1`,
    'camel segments, 1 MB': rep('FooBar2/', 1_000_000),
  }
  for (const [name, text] of Object.entries(cases)) {
    it(`${name} in under ${2000 * factor} ms`, () => {
      const t0 = performance.now()
      redact(text)
      expect(performance.now() - t0).toBeLessThan(2000 * factor)
    })
  }
})
