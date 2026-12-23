// Property tests (fast-check) for RFC 8785 canonicalisation: `jcs` in src/canonical.ts. Fixed seeds so a failure reproduces.
// Lone surrogates: `jcs` THROWS on them (the `canonicalize` library rejects ill-formed strings, RFC 8785 requires well-formed
// I-JSON); the bridge's `canonicalJson` escapes them instead.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { jcs } from '../src/index.ts'

/** Lone surrogates replaced by U+FFFD (String.prototype.toWellFormed is not in this build's lib). */
const wf = (s: string) => s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')

const SEED = 20261117

/** Any UTF-16 code unit string: astral pairs, U+2028/2029, controls and lone surrogates all occur. */
const anyUnits = fc.string({ unit: 'binary', maxLength: 12 })

describe('jcs properties (RFC 8785)', () => {
  it('lone surrogates: jcs refuses them, in a string, a key and an array', () => {
    const lone = fc.integer({ min: 0xd800, max: 0xdfff }).map((c) => String.fromCharCode(c))
    fc.assert(
      fc.property(anyUnits, lone, anyUnits, (a, l, b) => {
        // the "x" guards keep the lone unit from pairing with a neighbouring unit
        const s = `${wf(a)}x${l}x${wf(b)}`
        expect(() => jcs(s)).toThrow()
        expect(() => jcs({ [s]: 1 })).toThrow()
        expect(() => jcs([s])).toThrow()
      }),
      { seed: SEED + 4, numRuns: 200 },
    )
  })
})
