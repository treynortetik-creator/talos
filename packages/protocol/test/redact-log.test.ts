// #1812 R1-3: the bridge's logger redacts with `redact(text, { log: true })`: only the credential-shaped rules. The generic 32+ character
// rule and the connection-id rule stay out, so ids, UUIDs, hashes and long names stay readable in bridge.log. Every other caller of
// redact() gets the same bytes as before.
import { describe, expect, it } from 'vitest'
import { redact } from '../src/redact.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const UUID = '123e4567-e89b-12d3-a456-426614174000'
const SHA = 'a'.repeat(64)

describe('redact with { log: true }', () => {
  it('leaves ids, UUIDs, hashes, long names and path segments readable', () => {
    for (const s of [
      `conn ${CONN} failed`,
      `id ${UUID} ok`,
      `sha ${SHA}`,
      `long thread name ${'x'.repeat(40)}`,
      `/home/alex/${'seg'.repeat(15)}/f`,
      'slack bot token not saved',
      `thread th_0123456789abcdef012345 closed`,
    ])
      expect(redact(s, { log: true }), s).toBe(s)
  })

  it('still cuts credentials', () => {
    const cases: Array<[string, string]> = [
      ['xox' + 'b-1234567890-abcd', 'xoxb'],
      ['failed xox' + 'p-1234567890-abcd twice', 'xoxp'],
      ['token=abc123def456', 'abc123def456'],
      ['Bearer abcdef', 'abcdef'],
      ['Authorization: Basic Zm9vOmJhcg==', 'Zm9vOmJhcg'],
      ['sk' + '-ant-abcdefgh12345', 'abcdefgh12345'],
      [`talos-link:h/${CONN}/${'A'.repeat(43)}`, 'AAAA'],
      ['https://u:pw@host/x', ':pw@'],
      ['client_secret: "correct horse"', 'horse'],
    ]
    for (const [s, gone] of cases) expect(redact(s, { log: true }), s).not.toContain(gone)
  })
})

describe('redact without the option is unchanged', () => {
  it('gives the same bytes as before for the shared callers', () => {
    const golden: Array<[string, string]> = [
      [`conn ${CONN} failed`, 'conn cn_[redacted] failed'],
      [`id ${UUID} ok`, 'id [redacted] ok'],
      [`sha ${SHA}`, 'sha [redacted]'],
      [`long thread name ${'x'.repeat(40)}`, 'long thread name [redacted]'],
      [`/home/alex/${'seg'.repeat(15)}/f`, '/home/alex/[redacted]/f'],
      ['token=abc123def456', 'token=[redacted]'],
      ['Bearer abcdef', 'Bearer [redacted]'],
      ['xox' + 'b-1234567890-abcd', '[redacted]'],
      ['sk' + '-ant-abcdefgh12345', '[redacted]'],
      [`talos-link:h/${CONN}/${'A'.repeat(43)}`, 'talos-link:[redacted]'],
      ['plain text 12345', 'plain text 12345'],
      ['https://u:pw@host/x', 'https://u:[redacted]@host/x'],
      ['x'.repeat(40), '[redacted]'],
    ]
    for (const [s, out] of golden) expect(redact(s), s).toBe(out)
  })
})
