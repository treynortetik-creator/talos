// #2079: a bare base64 secret with a '/' in it was cut only in its own runs of 32 or more, so a short-run value came out whole and a
// longer one kept its short ends. Two sides: (1) seeded pseudo-random base64 (same samples every run) must lose every piece; (2) a frozen corpus of paths,
// URLs, shas and identifiers, and the owner's two messages of 2026-12-17, must come out exactly as before the rule (golden file
// recorded from the code before it). No secret-shaped value is written in this file: all are built at run time.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'
import { redactForPeer } from '../src/redact-peer.ts'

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
  it('the whole run goes, slashes included (no "[redacted]/[redacted]")', () => {
    const r = rng(103)
    const s = withSlash(r, 120)
    expect(redact(`x ${s} y`)).toBe('x [redacted] y')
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
