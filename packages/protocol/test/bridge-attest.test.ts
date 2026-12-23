// gate-reads: packages/protocol/fixtures/bridge-attest/vectors.json
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { type AttestVerdict, attestBytes, certBytes, checkAttest, parseStrictJson } from '../src/index.ts'

const dir = new URL('../', import.meta.url)
const v = JSON.parse(readFileSync(new URL('fixtures/bridge-attest/vectors.json', dir), 'utf8')) as {
  nonce: string
  origin: string
  relay_id: string
  keys: Record<string, { seed_hex: string; pubkey: string; fp: string }>
  attest_bytes_hex: string
  attest_sig: string
  cert_bytes_hex: string
  cert_sig: string
  cases: {
    name: string
    context: 'pair' | 'reconnect'
    pinned_fp: string
    body?: string
    body_hex: string
    expect: AttestVerdict
  }[]
}

describe('attest bytes', () => {
  test('the attest bytes are the tag, nonce, origin and fp as text, LF only, no trailing LF', () => {
    const want = `talos-bridge-attest/v1\n${v.nonce}\n${v.origin}\n${v.keys.k2?.fp}`
    expect(Buffer.from(attestBytes(v.nonce, v.origin, v.keys.k2?.fp as string)).toString('utf8')).toBe(want)
    expect(Buffer.from(v.attest_bytes_hex, 'hex').toString('utf8')).toBe(want)
  })
  test('the certificate bytes are the tag, relay_id, old fp and new fp as text', () => {
    const want = `talos-rotate-cert/v1\n${v.relay_id}\n${v.keys.k0?.fp}\n${v.keys.k1?.fp}`
    expect(Buffer.from(certBytes(v.relay_id, v.keys.k0?.fp as string, v.keys.k1?.fp as string)).toString('utf8')).toBe(
      want,
    )
    expect(Buffer.from(v.cert_bytes_hex, 'hex').toString('utf8')).toBe(want)
  })
  test('the top-level signatures verify with node:crypto', async () => {
    const { createPublicKey, verify } = await import('node:crypto')
    const pub = (b64: string) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64 }, format: 'jwk' })
    expect(
      verify(
        null,
        Buffer.from(v.attest_bytes_hex, 'hex'),
        pub(v.keys.k2?.pubkey as string),
        Buffer.from(v.attest_sig, 'base64url'),
      ),
    ).toBe(true)
    expect(
      verify(
        null,
        Buffer.from(v.cert_bytes_hex, 'hex'),
        pub(v.keys.k0?.pubkey as string),
        Buffer.from(v.cert_sig, 'base64url'),
      ),
    ).toBe(true)
  })
})

describe('strict JSON depth', () => {
  test('16 levels parse, 17 do not', () => {
    expect(parseStrictJson(`${'['.repeat(16)}${']'.repeat(16)}`)).toBeDefined()
    expect(parseStrictJson(`${'['.repeat(17)}${']'.repeat(17)}`)).toBeUndefined()
    expect(parseStrictJson(`${'[{"a":'.repeat(8)}1${'}]'.repeat(8)}`)).toBeDefined()
    expect(parseStrictJson(`${'[{"a":'.repeat(8)}[1]${'}]'.repeat(8)}`)).toBeUndefined()
  })
})

describe('bridge-attest vectors', () => {
  test.each(v.cases)('$name', async (c) => {
    const got = await checkAttest({
      body: new Uint8Array(Buffer.from(c.body_hex, 'hex')),
      nonce: v.nonce,
      origin: v.origin,
      relayId: v.relay_id,
      pinnedFp: c.pinned_fp,
      context: c.context,
    })
    expect(got).toEqual(c.expect)
  })
})
