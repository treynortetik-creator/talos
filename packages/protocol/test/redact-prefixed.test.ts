import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact'

describe('redact: well-known token prefixes and passphrase names', () => {
  const cases: [string, string][] = [
    ['glpat', 'token glp' + 'at-Ab3dEf6hIj9kLm2nOp5q here'],
    ['ghp', 'x ghp_Ab3dEf6hIj9kLm2nOp5q y'],
    ['gho', 'x gho_Ab3dEf6hIj9kLm2nOp5q y'],
    ['ghs', 'x ghs_Ab3dEf6hIj9kLm2nOp5q y'],
    ['github_pat', 'x github_pat_Ab3dEf6hIj9kLm2nOp5q y'],
    ['xoxb', 'x xox' + 'b-123-Ab3dEf6 y'],
    ['xoxp', 'x xox' + 'p-Ab3dEf6hIj y'],
    ['AIza', 'x AIzaAb3dEf6hIj9kLm2nOp5q y'],
    ['sk-ant', 'x sk' + '-ant-Ab3dEf6hIj9kLm2nOp5q y'],
  ]
  for (const [name, input] of cases) {
    it(`cuts ${name}`, () => {
      const out = redact(input)
      expect(out).toContain('[redacted]')
      expect(out).not.toMatch(/Ab3dEf6/)
    })
  }
  it('cuts PASSPHRASE and *_PASSPHRASE values', () => {
    expect(redact('PASSPHRASE=Zq8rT2vB6nM4kL1x')).toBe('PASSPHRASE=[redacted]')
    expect(redact('GPG_PASSPHRASE: Zq8rT2vB6nM4kL1x')).not.toContain('Zq8rT2')
    expect(redact('?passphrase=Zq8rT2vB6nM4kL1x&a=1')).toBe('?passphrase=[redacted]&a=1')
  })
  it('keeps ordinary text', () => {
    expect(redact('see ghost_town and xoxo-love and glpat')).toBe('see ghost_town and xoxo-love and glpat')
  })
  it('a bare AWS secret key with no key id on its line is cut by shape (mixed case, digits and slashes, no path in it; #2079)', () => {
    const k = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
    expect(redact(`key ${k} end`)).toBe('key [redacted] end')
  })
})
