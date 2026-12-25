// gate-reads: packages/protocol/test-vectors/invite-parse.json packages/protocol/fixtures/bridge-attest/vectors.json packages/protocol/fixtures/agent-request/* packages/protocol/fixtures/frames/* packages/protocol/fixtures/push-rich/*
// Signed bytes, pairing codes and the vectors the Mac and the phone share.
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, test } from 'vitest'
import wire from '../fixtures/act-device/swift-wire.json' with { type: 'json' }
import V from '../fixtures/act-device/vectors.json' with { type: 'json' }
import {
  AGENT_REQUEST_SIGNED_MAX,
  AgentRequestFile,
  type AttestVerdict,
  actSigningInput,
  b64urlDecode,
  b64urlEncode,
  bindingMac,
  bridgeHttpString,
  bridgeKeyFingerprint,
  bridgeKeyFingerprintFromB64,
  bridgeKeyId,
  buildAgentRequestProof,
  checkAttest,
  checkNativeAct,
  createDeviceKey,
  createExtractableDeviceKeyForTests,
  Device,
  deriveEnrollBind,
  fingerprintWords,
  formatEnrollLink,
  fromUtf8,
  hkdfSha256,
  hmacSha256,
  importBridgePrivateKey,
  importRawP256,
  isDevInvite,
  isFrameFor,
  jcs,
  joinSigString,
  loginProofCodeId,
  NativeActWire,
  NOTICE_TITLE,
  newEnrollCode,
  newUlid,
  normalizeEnrollCode,
  openPush,
  ownerSignedString,
  parseEnrollFragment,
  parseEnrollLink,
  parseFrame,
  parseInvite,
  parseStrictJson,
  sha256,
  sha256Hex,
  shownHash,
  signBridgeHttp,
  signDeviceProof,
  signOwnerFrame,
  toHex,
  utf8,
  verifyBinding,
  verifyBridgeHttp,
  verifyDeviceProof,
  verifyEnrollment,
  verifyOwnerFrame,
  verifyOwnerSignedString,
} from '../src/index.ts'
import { loadTestKey } from './helpers.ts'

describe('canonical', () => {
  describe('jcs (RFC 8785)', () => {
    it('sorts keys by UTF-16 code unit (RFC 8785 3.2.3)', () => {
      const input = {
        '\u20ac': 'Euro Sign',
        '\r': 'Carriage Return',
        '\ufb33': 'Hebrew Letter Dalet With Dagesh',
        '1': 'One',
        '\ud83d\ude00': 'Emoji: Grinning Face',
        '\u0080': 'Control',
        '\u00f6': 'Latin Small Letter O With Diaeresis',
      }
      const order = ['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33'] as const
      const expected = `{${order.map((k) => `${JSON.stringify(k)}:${JSON.stringify(input[k])}`).join(',')}}`
      expect(jcs(input)).toBe(expected)
    })

    it('matches the RFC 8785 3.2.2 example', () => {
      const input = JSON.parse(
        '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
      )
      expect(jcs(input)).toBe(
        '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"\u20ac$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
      )
    })

    it('serializes numbers per ECMAScript (RFC 8785 appendix B samples)', () => {
      expect(jcs([0, -0, 1e21, 1e-7, 0.000001, 4.5, 123456789012345680000])).toBe(
        '[0,0,1e+21,1e-7,0.000001,4.5,123456789012345680000]',
      )
    })

    it('throws on non-serializable input', () => {
      expect(() => jcs(undefined)).toThrow()
    })
  })

  describe('sha256 / hmac / hkdf match node:crypto', () => {
    it('sha256 on known and random inputs', () => {
      expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
      expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
      for (const n of [1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_000]) {
        const b = randomBytes(n)
        expect(toHex(sha256(b))).toBe(createHash('sha256').update(b).digest('hex'))
      }
    })
    it('hmac-sha256 incl. long keys', () => {
      for (const kl of [0, 7, 32, 64, 65, 200]) {
        const key = randomBytes(kl)
        const msg = randomBytes(300)
        expect(toHex(hmacSha256(key, msg))).toBe(createHmac('sha256', key).update(msg).digest('hex'))
      }
    })
    it('hkdf-sha256 incl. empty salt (RFC 5869)', () => {
      for (const salt of [new Uint8Array(0), randomBytes(16)]) {
        const ikm = randomBytes(26)
        const info = utf8('talos-enroll-auth/v1')
        const expected = Buffer.from(hkdfSync('sha256', ikm, salt, info, 42)).toString('hex')
        expect(toHex(hkdfSha256(ikm, salt, info, 42))).toBe(expected)
      }
    })
  })
})

describe('login proof', () => {
  // Item 3: the sign-in proof reuses the enrollment proof; the label keeps the two apart. Device lists from older relays still parse.
  describe('login proof', () => {
    it('verifies for the same nonce, passkey and device, and for nothing else', async () => {
      const k = await createExtractableDeviceKeyForTests()
      const other = await createExtractableDeviceKeyForTests()
      const nonce = 'N'.repeat(43)
      const args = { nonce, codeId: loginProofCodeId('cred-1'), deviceId: k.deviceId }
      const sig = await signDeviceProof(k.privateKey, args)
      expect(await verifyDeviceProof(k.publicJwk, { ...args, sig })).toBe(true)
      expect(await verifyDeviceProof(k.publicJwk, { ...args, nonce: 'M'.repeat(43), sig })).toBe(false)
      expect(await verifyDeviceProof(k.publicJwk, { ...args, codeId: loginProofCodeId('cred-2'), sig })).toBe(false)
      expect(await verifyDeviceProof(k.publicJwk, { ...args, codeId: 'a'.repeat(32), sig })).toBe(false) // an enrollment code id
      expect(await verifyDeviceProof(other.publicJwk, { ...args, sig })).toBe(false)
    })
  })

  describe('Device list', () => {
    it('parses an entry from an older relay (no shared_passkey) and from a newer one', async () => {
      const k = await createExtractableDeviceKeyForTests()
      const base = {
        id: k.deviceId,
        name: 'Phone',
        pubkey_jwk: k.publicJwk,
        pinned: true,
        revoked: false,
        created_at: '2026-10-01T00:00:00.000Z',
        last_used_at: null,
      }
      expect(Device.safeParse(base).success).toBe(true)
      expect(Device.safeParse({ ...base, shared_passkey: true }).success).toBe(true)
    })
  })
})

describe('fingerprint', () => {
  describe('fingerprintWords', () => {
    it('is stable: pinned vectors', () => {
      // base32 "aaaaaaaa" = bytes 00 00 00 00 -> even, odd, even, odd lists at index 0
      expect(fingerprintWords('d_aaaaaaaaaaaaaaaaaaaa')).toEqual(['aardvark', 'adroitness', 'aardvark', 'adroitness'])
      // base32 "77777777" = bytes ff ff ff ff
      expect(fingerprintWords('d_77777777777777777777')).toEqual(['Zulu', 'Yucatán', 'Zulu', 'Yucatán'])
      expect(fingerprintWords('d_k3j2h4g5f6d7s2a7q2w3')).toEqual(fingerprintWords('d_k3j2h4g5f6d7s2a7q2w3'))
    })
  })
})

describe('enroll', () => {
  describe('enrollment', () => {
    it('codes are 26 Crockford chars with a top char <= 7 (128 bits)', () => {
      for (let i = 0; i < 200; i++) {
        const c = newEnrollCode()
        expect(c).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
        expect(normalizeEnrollCode(c)).toBe(c)
      }
    })
    it('normalizes look-alikes and hyphens, rejects junk', () => {
      expect(normalizeEnrollCode('0'.repeat(26))).toBe('0'.repeat(26))
      expect(normalizeEnrollCode(`o${'0'.repeat(25)}`)).toBe('0'.repeat(26))
      expect(normalizeEnrollCode(`1${'l'.repeat(25)}`)).toBe('1'.repeat(26))
      expect(normalizeEnrollCode('short')).toBeNull()
      expect(normalizeEnrollCode(`U${'0'.repeat(25)}`)).toBeNull()
      expect(normalizeEnrollCode(`Z${'0'.repeat(25)}`)).toBeNull()
    })
    it('binding round trip, and failure on any changed input', async () => {
      const code = newEnrollCode()
      const k = await createDeviceKey()
      const binding = bindingMac(deriveEnrollBind(code), k.deviceId, k.publicJwk)
      expect(verifyBinding(code, k.deviceId, k.publicJwk, binding)).toBe(true)
      const other = await createDeviceKey()
      expect(verifyBinding(code, k.deviceId, other.publicJwk, binding)).toBe(false) // relay swaps in its own key
      expect(verifyBinding(code, other.deviceId, k.publicJwk, binding)).toBe(false)
      expect(verifyBinding(newEnrollCode(), k.deviceId, k.publicJwk, binding)).toBe(false)
      expect(verifyBinding(code, k.deviceId, k.publicJwk, 'AAAA')).toBe(false)
      expect(verifyBinding('garbage', k.deviceId, k.publicJwk, binding)).toBe(false)
    })
    it('verifyEnrollment also checks that the device id is the key', async () => {
      const code = newEnrollCode()
      const k = await createDeviceKey()
      const other = await createDeviceKey()
      const binding = bindingMac(deriveEnrollBind(code), k.deviceId, k.publicJwk)
      expect(await verifyEnrollment(code, k.deviceId, k.publicJwk, binding)).toBe(true)
      // a valid MAC over a device id that is not the hash of the key must still fail
      const liarBinding = bindingMac(deriveEnrollBind(code), other.deviceId, k.publicJwk)
      expect(verifyBinding(code, other.deviceId, k.publicJwk, liarBinding)).toBe(true)
      expect(await verifyEnrollment(code, other.deviceId, k.publicJwk, liarBinding)).toBe(false)
    })
  })
})

describe('enroll link', () => {
  const _code = newEnrollCode()

  describe('bridge key fingerprint', () => {
    const raw = Uint8Array.from({ length: 32 }, (_, i) => i)
    test('is the full sha256 of the raw key, base64url, 43 chars', () => {
      const want = createHash('sha256').update(raw).digest('base64url')
      expect(bridgeKeyFingerprint(raw)).toBe(want)
      expect(want).toHaveLength(43)
      expect(bridgeKeyFingerprintFromB64(b64urlEncode(raw))).toBe(want)
    })

    test('the B64 form refuses a key that is not 32 bytes', () => {
      expect(() => bridgeKeyFingerprintFromB64(b64urlEncode(new Uint8Array(31)))).toThrow()
      expect(() => bridgeKeyFingerprintFromB64('')).toThrow()
    })

    test('a setup link the Mac prints reads back whole, and one with a bad fingerprint is never made', () => {
      const made = formatEnrollLink('https://relay.example', newEnrollCode(), 'A'.repeat(43))
      expect(parseEnrollFragment(made)).toMatchObject({ ok: true, fp: 'A'.repeat(43) })
      expect(() => formatEnrollLink('https://relay.example', newEnrollCode(), 'short')).toThrow()
    })
  })

  // The shared cases (the iPhone app's Swift parser runs the same file): every one, exactly.
  describe('enroll link vectors', () => {
    const { cases } = JSON.parse(
      readFileSync(new URL('../fixtures/enroll-link/vectors.json', import.meta.url), 'utf8'),
    ) as { cases: { name: string; link: string; ok: boolean; code?: string; fp?: string; error?: string }[] }
    test.each(cases)('$name', ({ link, ok, code, fp, error }) => {
      const want = ok ? { ok, code, ...(fp ? { fp } : {}) } : { ok, error }
      expect(parseEnrollFragment(link)).toEqual(want)
    })
  })

  // The whole link, origin and all, as the iPhone app scans it (parseEnrollLink): the same file's `links`.
  describe('enroll link vectors: whole links', () => {
    const { links } = JSON.parse(
      readFileSync(new URL('../fixtures/enroll-link/vectors.json', import.meta.url), 'utf8'),
    ) as {
      links: { name: string; link: string; ok: boolean; origin?: string; code?: string; fp?: string; error?: string }[]
    }
    test.each(links)('$name', ({ link, ok, origin, code, fp, error }) => {
      const want = ok ? { ok, origin, code, ...(fp ? { fp } : {}) } : { ok, error }
      expect(parseEnrollLink(link)).toEqual(want)
      // and the origin is the one a browser's URL parser (so the web view) gives the same link
      if (ok) expect(new URL(link.trim()).origin, 'WHATWG origin').toBe(origin)
    })
  })
})

describe('invite', () => {
  // The invite-text parser against the vectors the Swift twin shares (test-vectors/invite-parse.json).
  type Vector =
    | { name: string; input: string; ok: true; host: string; origin: string; code: string | null; dev_only: boolean }
    | { name: string; input: string; ok: false }
  const vectors = JSON.parse(readFileSync(new URL('../test-vectors/invite-parse.json', import.meta.url), 'utf8')) as {
    v: 1
    cases: Vector[]
  }

  describe('parseInvite: the shared vectors', () => {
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
      for (const v of [
        '\u0000',
        'https://',
        '://',
        '#c=',
        '[',
        'a'.repeat(5000),
        'https://[::1',
        '%%%',
        'http://:80',
      ]) {
        expect(() => parseInvite(v)).not.toThrow()
        expect(parseInvite(v)).toBeNull()
      }
      expect(parseInvite(undefined as unknown as string)).toBeNull()
    })
    it('the signed string is exactly talos-join/1|host|code', () => {
      expect(joinSigString('relay.example.com', 'CODE')).toBe('talos-join/1|relay.example.com|CODE')
    })
  })
})

describe('bridge attest', () => {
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
})

describe('bridge system post fixture', () => {
  // The Mac app signs its own system row for the phone (when Main and its bridge are down, and config.json may be what is
  // broken), in Swift. Swift cannot import this code, so apps/desktop/Tests/Fixtures/bridge-system-post.json pins what this
  // code produces for fixed inputs, and the Swift tests (SystemPostTests) check the Mac against it. This keeps the file honest:
  // a change to the signing string, the header or the reply frame shows here first.
  type Fixture = {
    key_file: { v: 1; pkcs8: string; public: string; key_id: string }
    method: string
    path: string
    ts: number
    nonce: string
    body: string
    signing_string: string
    authorization: string
  }

  const fixture = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../apps/desktop/Tests/Fixtures/bridge-system-post.json'), 'utf8'),
  ) as Fixture

  describe("the Mac's system-post fixture is what the bridge's own code makes", () => {
    it('the same signing string and the same header, from the same key, and the relay accepts it', async () => {
      const k = fixture.key_file
      expect(bridgeKeyId(b64urlDecode(k.public))).toBe(k.key_id)
      const args = {
        method: fixture.method,
        pathWithQuery: fixture.path,
        ts: fixture.ts,
        nonce: fixture.nonce,
        body: fixture.body,
      }
      expect(bridgeHttpString(args)).toBe(fixture.signing_string)
      const header = await signBridgeHttp({
        privateKey: await importBridgePrivateKey(k.pkcs8),
        keyId: k.key_id,
        ...args,
      })
      expect(header).toBe(fixture.authorization)
      const ok = await verifyBridgeHttp({
        header,
        method: fixture.method,
        pathWithQuery: fixture.path,
        body: fixture.body,
        nowS: fixture.ts,
        keys: [{ keyId: k.key_id, publicKeyB64: k.public }],
      })
      expect(ok.ok).toBe(true)
    })

    it('the body is a reply frame the bridge may send: a system row, headless', () => {
      const r = parseFrame(JSON.parse(fixture.body), { direction: 'bridge_to_relay' })
      expect(r.ok).toBe(true)
      if (!r.ok || r.frame.type !== 'reply') throw new Error('not a reply')
      expect(r.frame.message).toMatchObject({ author: 'system', via: 'headless', kind: 'text', format: 'plain' })
    })
  })
})

describe('agent request proof', () => {
  // The owner's proof in agent-request.json (frames.ts `AgentRequestProof`, built by `buildAgentRequestProof`). The fixtures in
  // fixtures/agent-request/ are shared with the Mac app's Swift tests (AgentRequestProofTests.swift): a real `agent.recover` signed with the
  // committed test device key exactly as the web app signs (signOwnerFrame), and the request file the bridge writes from it. Both sides check
  // the same bytes, so a drift in either one fails here or there. Whoever changes the frame makes new fixtures; the generator that made these is in git at cd08afee5.
  const DIR = join(import.meta.dirname, '..', 'fixtures', 'agent-request')
  const FRAME_TS = '2026-11-12T17:00:00.000Z'
  const read = (name: string) => JSON.parse(readFileSync(join(DIR, name), 'utf8')) as Record<string, unknown>
  describe("agent-request.json's proof", () => {
    it('the shared fixture is a real agent.recover, signed by the test key, and its proof is the bytes the bridge verifies', async () => {
      const key = loadTestKey()
      const frame = read('agent-recover-signed.json')
      expect(parseFrame(frame).ok).toBe(true)
      expect(await verifyOwnerFrame(frame, key.publicJwk)).toBe(true)
      const file = AgentRequestFile.parse(read('agent-request-owner.json'))
      const proof = file.proof
      if (!proof) throw new Error('fixture has no proof')
      expect(proof).toEqual(buildAgentRequestProof(frame))
      const signed = fromUtf8(b64urlDecode(proof.signed_b64url))
      expect(signed).toBe(ownerSignedString(frame))
      expect(await verifyOwnerSignedString(signed, proof.osig, proof.device_id, key.publicJwk)).toBe(true)
      expect(await verifyOwnerFrame({ ...JSON.parse(signed), osig: proof.osig }, key.publicJwk)).toBe(true)
      expect(JSON.parse(signed)).toMatchObject({
        type: 'agent.recover',
        action: 'restart',
        control_id: file.control_id,
      })
      // the real file is small; the signed text is far under its cap
      expect(readFileSync(join(DIR, 'agent-request-owner.json')).length).toBeLessThan(1024)
      expect(proof.signed_b64url.length).toBeLessThan(AGENT_REQUEST_SIGNED_MAX / 2)
    })

    it('the unsigned fields (relay, stepup_token) are not in the proof, so a relay stamp cannot change it', async () => {
      const frame = read('agent-recover-signed.json')
      const stamped = { ...frame, relay: { seq: 9, received_at: FRAME_TS }, stepup_token: 'x' }
      expect(buildAgentRequestProof(stamped)).toEqual(buildAgentRequestProof(frame))
      expect(await verifyOwnerFrame(stamped, loadTestKey().publicJwk)).toBe(true)
    })
  })
})

describe('agent recover', () => {
  // Phone recovery frames: a signed agent.recover and its result, and the request file the Mac app reads. An older relay
  // (the parser from the commit before this one, via git archive) must refuse the frame, so a new app against it fails closed.
  const here = join(import.meta.dirname, '..')
  const fx = (n: string) => JSON.parse(readFileSync(join(here, 'fixtures', 'frames', `${n}.json`), 'utf8'))

  describe('agent.recover frames', () => {
    it('a signed restart parses; an unknown or retired action still parses (the receiver refuses it in words), junk does not', () => {
      const f = fx('agent.recover')
      expect(parseFrame(f, { direction: 'app_to_relay' }).ok).toBe(true)
      expect(parseFrame({ ...f, action: 'restore_last_good' }).ok).toBe(true) // an old cached app
      expect(parseFrame({ ...f, action: 'wipe' }).ok).toBe(true)
      expect(parseFrame({ ...f, action: '' }).ok).toBe(false)
      expect(parseFrame({ ...f, action: 'x'.repeat(500) }).ok).toBe(false)
      expect(parseFrame({ ...f, action: 7 }).ok).toBe(false)
    })

    it('an unsigned one does not parse', () => {
      const { osig: _o, ...unsigned } = fx('agent.recover')
      expect(parseFrame(unsigned).ok).toBe(false)
      const { device_id: _d, ...noDevice } = fx('agent.recover')
      expect(parseFrame(noDevice).ok).toBe(false)
    })

    it('the request goes app to bridge and the result comes back; neither goes the other way', () => {
      expect(isFrameFor('app_to_relay', { type: 'agent.recover' })).toBe(true)
      expect(isFrameFor('relay_to_bridge', { type: 'agent.recover' })).toBe(true)
      expect(isFrameFor('bridge_to_relay', { type: 'agent.recover' })).toBe(false)
      expect(isFrameFor('bridge_to_relay', { type: 'agent.recover.result' })).toBe(true)
      expect(isFrameFor('relay_to_app', { type: 'agent.recover.result' })).toBe(true)
      expect(isFrameFor('app_to_relay', { type: 'agent.recover.result' })).toBe(false)
    })
  })
})

describe('act device swift', () => {
  // A card Approve signed by the phone's Swift code (TalosPushCore ActDeviceTests, with the throwaway key in the vectors)
  // passes the same chain the relay and the Mac run. Regenerate after new vectors:
  // TALOS_WRITE_SWIFT_WIRE=1 swift test --filter ActDeviceTests (in apps/mobile/ios/TalosPushCore).
  describe('a frame signed in Swift', () => {
    it('is accepted', async () => {
      const r = await checkNativeAct(wire, V.device_pub as never, Date.parse(V.now))
      expect(r.ok && r.act.a).toBe('approve')
      expect(r.ok && r.cert?.act_pub).toBe(V.act_pub)
    })
  })
})

describe('schedule patch form save', () => {
  // `form_save` on the owner's signed schedule.patch: "Save in my own schedule form". It is part of what the device signs, only
  // `true` means anything, and a frame from before it (no field) is unchanged.
  const change = { op: 'delete', id: 'daily-digest', base_etag: `sha256:${'0'.repeat(64)}` }
  const base = () => ({
    v: 1,
    type: 'schedule.patch',
    id: newUlid(),
    ts: new Date().toISOString(),
    change,
    thread_id: 'general',
  })

  describe('schedule.patch form_save', () => {
    it('is inside the signature: adding it to, or taking it from, a signed frame breaks the signature', async () => {
      const key = await createDeviceKey()
      const without = await signOwnerFrame({ ...base(), device_id: key.deviceId }, key.privateKey)
      const withField = await signOwnerFrame({ ...base(), device_id: key.deviceId, form_save: true }, key.privateKey)
      expect(await verifyOwnerFrame(without, key.publicJwk)).toBe(true)
      expect(await verifyOwnerFrame(withField, key.publicJwk)).toBe(true)
      expect(await verifyOwnerFrame({ ...without, form_save: true }, key.publicJwk)).toBe(false)
      const { form_save: _removed, ...stripped } = withField
      expect(await verifyOwnerFrame(stripped, key.publicJwk)).toBe(false)
      expect(ownerSignedString(withField)).toContain('"form_save":true')
    })
  })
})

describe('push rich vectors', () => {
  // The fixed bytes the phone's Swift code is checked against (apps/mobile/ios/TalosPushCore RichPushTests reads the same
  // file). If the seal format, the signing input or the shown-text hash changes here, this goes red and the file must be
  // regenerated (`node scripts/gen-push-rich-vectors.ts`), which in turn makes the Swift tests fail until the phone matches.
  const V = JSON.parse(readFileSync(new URL('../fixtures/push-rich/vectors.json', import.meta.url), 'utf8'))

  async function encPrivate(): Promise<CryptoKey> {
    // JWK needs x and y too; derive them from the published raw point
    const pub = b64urlDecode(V.enc_pub)
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      d: V.enc_priv_d,
      x: Buffer.from(pub.slice(1, 33)).toString('base64url'),
      y: Buffer.from(pub.slice(33)).toString('base64url'),
    }
    return crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  }

  describe('captured seals and actions', () => {
    it('opens the captured reply seal and the captured card seal with the phone key', async () => {
      const key = await encPrivate()
      const r = await openPush({ envelope: V.reply.envelope, encPrivate: key, deviceId: V.device_id, kind: 'reply' })
      expect(r).toMatchObject(V.reply.shows)
      const c = await openPush({
        envelope: V.approve.envelope,
        encPrivate: key,
        deviceId: V.device_id,
        kind: 'card',
        cardId: V.approve.card_id,
      })
      expect(c?.b).toBe(V.approve.notice)
      expect(c?.c).toBe(V.approve.card_id)
      expect(c?.s).toBe(V.approve.subtitle)
      expect(shownHash(V.approve.notice, V.approve.subtitle)).toBe(V.approve.shown)
      expect(shownHash(V.approve.notice)).not.toBe(V.approve.shown) // the subtitle is part of what was shown
      expect(V.approve.title).toBe(NOTICE_TITLE) // so is the title, which the phone sets itself
      expect(shownHash(V.approve.notice, V.approve.subtitle, 'Approve this')).not.toBe(V.approve.shown)
      const w = V.shown_wide
      expect(shownHash(w.body, w.subtitle, w.title)).toBe(w.shown)
    })
  })

  describe('an action signed by the Swift code', () => {
    const S = JSON.parse(readFileSync(new URL('../fixtures/push-rich/swift-act.json', import.meta.url), 'utf8'))
    it('passes the full chain the relay and the Mac run (device key -> grant -> action key), at the time it was tapped', async () => {
      const r = await checkNativeAct(S.wire, V.device_public_jwk, V.now_ms + 120_000)
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.act).toMatchObject({ a: 'reply', thread_id: 'general' })
    })
    it('is refused if one byte of the body changes', async () => {
      const wire = NativeActWire.parse({ ...S.wire, body: S.wire.body.replace('"reply"', '"repla"') })
      const grant = JSON.parse(wire.grant)
      const key = await importRawP256(grant.act_pub, 'verify')
      const ok = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        b64urlDecode(wire.asig),
        new TextEncoder().encode(
          actSigningInput({
            device_id: wire.device_id,
            id: wire.id,
            ts: wire.ts,
            grant_osig: grant.osig,
            body: wire.body,
          }),
        ),
      )
      expect(ok).toBe(false)
    })
  })
})
