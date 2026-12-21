// gate-reads: packages/protocol/test-vectors/invite-parse.json
// The invite-text parser against the vectors the Swift twin shares (test-vectors/invite-parse.json).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { isDevInvite, JOIN_CODE_RE, joinSigString, parseInvite } from '../src/index.ts'

type Vector =
  | { name: string; input: string; ok: true; host: string; origin: string; code: string | null; dev_only: boolean }
  | { name: string; input: string; ok: false }
const vectors = JSON.parse(readFileSync(new URL('../test-vectors/invite-parse.json', import.meta.url), 'utf8')) as {
  v: 1
  cases: Vector[]
}

describe('parseInvite: the shared vectors', () => {
  it('has the vectors it is meant to check', () => {
    expect(vectors.v).toBe(1)
    expect(vectors.cases.length).toBeGreaterThan(40)
    expect(vectors.cases.some((c) => c.ok)).toBe(true)
    expect(vectors.cases.some((c) => !c.ok)).toBe(true)
    expect(new Set(vectors.cases.map((c) => c.name)).size).toBe(vectors.cases.length)
  })
  for (const c of vectors.cases) {
    it(c.name, () => {
      const got = parseInvite(c.input)
      if (c.ok) {
        expect(got).toEqual({ host: c.host, origin: c.origin, code: c.code })
        expect(got && isDevInvite(got), 'dev_only').toBe(c.dev_only)
      } else expect(got).toBeNull()
    })
  }
})

describe('parseInvite: limits', () => {
  it('never throws, whatever it is given', () => {
    for (const v of ['\u0000', 'https://', '://', '#c=', '[', 'a'.repeat(5000), 'https://[::1', '%%%', 'http://:80']) {
      expect(() => parseInvite(v)).not.toThrow()
      expect(parseInvite(v)).toBeNull()
    }
    expect(parseInvite(undefined as unknown as string)).toBeNull()
  })
  it('the code shape matches what relay invite mints (22 base64url characters)', () => {
    expect(JOIN_CODE_RE.test('AbCdEfGhIjKlMnOpQrSt_-')).toBe(true)
    expect(JOIN_CODE_RE.test('short')).toBe(false)
  })
  it('the signed string is exactly talos-join/1|host|code', () => {
    expect(joinSigString('relay.example.com', 'CODE')).toBe('talos-join/1|relay.example.com|CODE')
  })
})
