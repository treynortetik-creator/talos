// #2080: a bare base64 secret whose slash is written escaped (JSON's \/, a URL's %2F) was not cut: the run stopped at the \ or %.
// Seeded samples (same every run); no secret-shaped value is written here, all are built at run time.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'
import { redactForPeer } from '../src/redact-peer.ts'

const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}
const pieces = (s: string): string[] => s.split(/[/+=]/).filter((p) => p.length >= 6)
/** 30-byte base64 with a slash, mixed classes, whose slash-free pieces are not all path-like (the rule leaves those, by design). */
const samples = (seed: number, count: number): string[] => {
  const r = rng(seed)
  const out: string[] = []
  while (out.length < count) {
    const s = Buffer.from(Array.from({ length: 30 }, () => Math.floor(r() * 256))).toString('base64')
    if (s.includes('/') && !s.startsWith('/') && /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)) out.push(s)
  }
  return out
}
const SAMPLES = samples(2080, 300)
const left = (s: string, out: string) => pieces(s).filter((p) => out.includes(p))

describe('a bare base64 secret with an escaped slash is cut', () => {
  for (const [name, esc, wrap] of [
    ['JSON-escaped', (s: string) => s.replaceAll('/', '\\/'), (v: string) => `{"key":"${v}"}`],
    ['JSON-escaped, bare in a string', (s: string) => s.replaceAll('/', '\\/'), (v: string) => `out: "${v}" done`],
    ['percent-encoded', (s: string) => s.replaceAll('/', '%2F'), (v: string) => `value "${v}" next`],
    [
      'encodeURIComponent (+ is %2B, / is %2F), bare',
      (s: string) => encodeURIComponent(s),
      (v: string) => `value "${v}" next`,
    ],
    [
      'encodeURIComponent as a query value',
      (s: string) => encodeURIComponent(s),
      (v: string) => `https://h.example/p?v=${v}`,
    ],
    ['percent-encoded lower case', (s: string) => s.replaceAll('/', '%2f'), (v: string) => `value ${v} next`],
  ] as const) {
    it(`${name}: no piece of 6+ characters is left (all but the by-design path-like ones)`, () => {
      let kept = 0
      for (const s of SAMPLES) {
        const out = redact(wrap(esc(s)))
        if (left(s, out).length) kept++
        expect(redactForPeer(wrap(esc(s))).text).not.toBe(wrap(esc(s)))
      }
      expect(kept).toBeLessThanOrEqual(2) // the plain rule keeps about 0.1% of values whose every piece reads as a name
    })
  }
})

describe('a key with + and / written with encodeURIComponent', () => {
  const plus = SAMPLES.filter((s) => s.includes('+'))
  it('the samples really contain + (so the test exercises %2B)', () => expect(plus.length).toBeGreaterThan(50))
  it('is cut whole for every sample with a +', () => {
    for (const s of plus) {
      const v = encodeURIComponent(s)
      expect(v).toContain('%2B')
      expect(left(s, redact(`value "${v}" next`)), s).toEqual([])
    }
  })
  it('a key with + and no slash is cut too', () => {
    const v = encodeURIComponent('Ab3+Cd4+Ef5+Gh6+Ij7+Kl8+Mn9+Op0+Qr1x')
    expect(redact(`value "${v}" next`)).not.toMatch(/Ab3|Gh6|Qr1x/)
  })
})

describe('escaped slashes in ordinary text stay', () => {
  it('leaves paths, URLs and short escaped text alone', () => {
    for (const t of [
      '{"path":"src\\/components\\/Button\\/index.tsx"}',
      'https://example.com/a%2Fb%2Fc/readme',
      'GET /v1/files%2Fnotes%2Fdraft HTTP/1.1',
      'open "node_modules\\/@scope\\/pkg\\/dist\\/index.js"',
      'q=docs%2Bguide%2Fgetting%2Bstarted%2Finstall',
      'q=docs%2Fguide%2Fgetting-started%2Finstall%2Fmac',
    ])
      expect(redact(t), t).toBe(t)
  })
})
