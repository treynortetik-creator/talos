// The private card for a password or key (#2464): the seal, the frames and the kind. Values here are made up and obviously fake.
import { describe, expect, it } from 'vitest'
import { cardOffersAlways } from '../src/config-propose.ts'
import { b64urlEncode, utf8 } from '../src/encoding.ts'
import { FRAME_TABLE, frameRow, V2_READ_OWNER_FRAME_TYPES } from '../src/frame-table.ts'
import { parseFrame } from '../src/frames.ts'
import { CARD_KIND_TABLE, isAgentCardKind } from '../src/models.ts'
import {
  newSecretKeyPair,
  openSecret,
  SECRET_CARD_FEATURE,
  SECRET_VALUE_MAX_BYTES,
  SecretCardPayload,
  sealSecret,
  secretLine,
  trimPastedLineEnd,
} from '../src/secret-card.ts'

const ids = { cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4AA', name: 'WEATHER_API_KEY', agent: 'General' }
const FAKE = 'fake-test-value-0000'

describe('sealing a value to a card', () => {
  it('round-trips awkward values exactly', async () => {
    const pair = await newSecretKeyPair()
    const values = [
      FAKE,
      'a$b "q" \'s\' #c d',
      'with space at end ',
      '🔑 emoji ✓',
      'x'.repeat(4096),
      'line\nbreak inside',
      '$(not run) `nor this`',
    ]
    for (const value of values) {
      const sealed = await sealSecret({ pub: pair.pub, ...ids, value })
      expect(await openSecret({ sealed, privateKey: pair.privateKey, ...ids })).toBe(value)
    }
  })

  it('does not carry the value in the sealed text, plain or in base64', async () => {
    const pair = await newSecretKeyPair()
    const sealed = await sealSecret({ pub: pair.pub, ...ids, value: FAKE })
    const text = JSON.stringify(sealed)
    expect(text).not.toContain(FAKE)
    expect(text).not.toContain(b64urlEncode(utf8(FAKE)))
    expect(text).not.toContain(btoa(FAKE))
  })

  it('opens for the card, name and agent it was made for, and no other', async () => {
    const pair = await newSecretKeyPair()
    const sealed = await sealSecret({ pub: pair.pub, ...ids, value: FAKE })
    const open = (o: Partial<typeof ids>) => openSecret({ sealed, privateKey: pair.privateKey, ...ids, ...o })
    expect(await open({})).toBe(FAKE)
    expect(await open({ cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4BB' })).toBeNull()
    expect(await open({ name: 'OTHER_KEY' })).toBeNull()
    expect(await open({ agent: 'Research' })).toBeNull()
  })

  it('does not open with another card key, nor with a changed byte', async () => {
    const pair = await newSecretKeyPair()
    const other = await newSecretKeyPair()
    const sealed = await sealSecret({ pub: pair.pub, ...ids, value: FAKE })
    expect(await openSecret({ sealed, privateKey: other.privateKey, ...ids })).toBeNull()
    const flipped = { ...sealed, ct: `${sealed.ct.startsWith('A') ? 'B' : 'A'}${sealed.ct.slice(1)}` }
    expect(await openSecret({ sealed: flipped, privateKey: pair.privateKey, ...ids })).toBeNull()
    expect(await openSecret({ sealed: 'nonsense', privateKey: pair.privateKey, ...ids })).toBeNull()
  })

  it('refuses an empty or over-long value with a fixed message that does not hold the value', async () => {
    const pair = await newSecretKeyPair()
    const big = FAKE + 'y'.repeat(SECRET_VALUE_MAX_BYTES)
    const err = await sealSecret({ pub: pair.pub, ...ids, value: big }).catch((e: Error) => e)
    expect((err as Error).message).toBe('secret value size')
    expect(String(err)).not.toContain(FAKE)
    await expect(sealSecret({ pub: pair.pub, ...ids, value: '' })).rejects.toThrow('secret value size')
  })

  it('a bad public key is a fixed failure', async () => {
    const err = await sealSecret({ pub: 'A'.repeat(87), ...ids, value: FAKE }).catch((e: Error) => e)
    expect(String(err)).not.toContain(FAKE)
  })
})

describe('line ends and one-line words', () => {
  it('removes only the line end a paste brings along, once', () => {
    expect(trimPastedLineEnd('abc\n')).toBe('abc')
    expect(trimPastedLineEnd('abc\r\n')).toBe('abc')
    expect(trimPastedLineEnd('abc \n')).toBe('abc ')
    expect(trimPastedLineEnd('abc\n\n')).toBe('abc\n')
    expect(trimPastedLineEnd(' abc')).toBe(' abc')
  })
  it('makes the agent words one line and cuts them', () => {
    expect(secretLine('Weather\nkey\u202e x', 40)).toBe('Weather key x')
    expect(secretLine('x'.repeat(200), 40)?.length).toBe(40)
    expect(secretLine('   ', 40)).toBeNull()
    expect(secretLine(5, 40)).toBeNull()
  })
})

describe('the frames', () => {
  const base = { v: 1, ts: '2026-12-22T12:00:00.000Z', device_id: 'd_abcdefghijklmnopqrst', osig: 'A'.repeat(86) }
  const give = async () => {
    const pair = await newSecretKeyPair()
    return {
      ...base,
      id: '01JBF3V7Q8K2M4N6P8R0S2T47B',
      type: 'secret.give',
      request_id: '01JBF3V7Q8K2M4N6P8R0S2T47C',
      card_id: ids.cardId,
      name: ids.name,
      agent: ids.agent,
      pub: pair.pub,
      sealed: await sealSecret({ pub: pair.pub, ...ids, value: FAKE }),
    }
  }

  it('secret.give goes from an app to the relay to the Mac, and only that way', async () => {
    const f = await give()
    expect(parseFrame(f, { direction: 'app_to_relay' }).ok).toBe(true)
    expect(parseFrame(f, { direction: 'relay_to_bridge' }).ok).toBe(true)
    expect(parseFrame(f, { direction: 'bridge_to_relay' }).ok).toBe(false)
    expect(parseFrame(f, { direction: 'relay_to_app' }).ok).toBe(false)
  })

  it('is signed, never durable, never queued: an ephemeral request answered to the asking socket', () => {
    expect(frameRow('secret.give')).toMatchObject({
      signed: 'owner',
      durable: false,
      consume: 'none',
      ephemeral: 'read',
    })
    expect(frameRow('secret.result')).toMatchObject({ signed: null, durable: false, toApps: false })
    expect(V2_READ_OWNER_FRAME_TYPES).toContain('secret.give')
    expect(FRAME_TABLE['secret.give'].live).toBe(true)
  })

  it('refuses a name that is not a shell name, a field it does not list, and an unsigned frame', async () => {
    const f = await give()
    expect(parseFrame({ ...f, name: 'weather key' }, { direction: 'app_to_relay' }).ok).toBe(false)
    expect(parseFrame({ ...f, name: '1KEY' }, { direction: 'app_to_relay' }).ok).toBe(false)
    expect(parseFrame({ ...f, value: FAKE }, { direction: 'app_to_relay' }).ok).toBe(false)
    const { osig: _o, ...unsigned } = f
    expect(parseFrame(unsigned, { direction: 'app_to_relay' }).ok).toBe(false)
  })

  it('a refused frame says nothing of the value', async () => {
    const f = await give()
    const r = parseFrame({ ...f, sealed: { ...f.sealed, ct: FAKE } }, { direction: 'app_to_relay' })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain(FAKE)
  })

  it('secret.result goes back to an app and carries words only', () => {
    const r = {
      v: 1,
      id: '01JBF3V7Q8K2M4N6P8R0S2T47D',
      ts: base.ts,
      type: 'secret.result',
      request_id: '01JBF3V7Q8K2M4N6P8R0S2T47C',
      card_id: ids.cardId,
      state: 'saved',
      text: 'Saved: Weather key',
    }
    expect(parseFrame(r, { direction: 'relay_to_app' }).ok).toBe(true)
    expect(parseFrame(r, { direction: 'bridge_to_relay' }).ok).toBe(true)
    expect(parseFrame({ ...r, state: 'maybe' }, { direction: 'relay_to_app' }).ok).toBe(false)
  })
})

describe('the card kind', () => {
  it('is minted by the bridge alone, handled by the bridge, never approved from a notification, never always-allowed', () => {
    expect(CARD_KIND_TABLE.secret).toMatchObject({ minter: 'bridge', bridgeHandled: true, nativeApprovable: false })
    expect(isAgentCardKind('secret')).toBe(false)
    expect(cardOffersAlways({ kind: 'secret', risk: 'low', fields: [] })).toBe(false)
  })
  it('names a feature the relay lists', () => {
    expect(SECRET_CARD_FEATURE).toBe('secret-card/1')
  })
  it('the payload takes a real key and refuses extra fields and bad names', async () => {
    const pair = await newSecretKeyPair()
    const ok = {
      v: 1,
      pub: pair.pub,
      name: ids.name,
      agent: 'General',
      agent_key: 'general',
      path: '/home/alex/.config/talos/app/keys/general/WEATHER_API_KEY',
    }
    expect(SecretCardPayload.safeParse(ok).success).toBe(true)
    expect(SecretCardPayload.safeParse({ ...ok, value: FAKE }).success).toBe(false)
    expect(SecretCardPayload.safeParse({ ...ok, name: 'bad name' }).success).toBe(false)
  })
})

describe('Settings frames: names and dates, never a value', () => {
  const base = { v: 1, ts: '2026-12-22T12:00:00.000Z', device_id: 'd_abcdefghijklmnopqrst', osig: 'A'.repeat(86) }
  const keys = {
    ...base,
    id: '01JBF3V7Q8K2M4N6P8R0S2T47B',
    type: 'secret.keys',
    request_id: '01JBF3V7Q8K2M4N6P8R0S2T47C',
  }
  it('secret.keys is a signed ephemeral request with three operations', () => {
    for (const op of ['list', 'prepare', 'delete'])
      expect(
        parseFrame({ ...keys, op, name: 'WEATHER_API_KEY', agent_key: 'general' }, { direction: 'app_to_relay' }).ok,
      ).toBe(true)
    expect(parseFrame({ ...keys, op: 'read' }, { direction: 'app_to_relay' }).ok).toBe(false)
    expect(parseFrame({ ...keys, op: 'list', value: FAKE }, { direction: 'app_to_relay' }).ok).toBe(false)
    expect(frameRow('secret.keys')).toMatchObject({ signed: 'owner', durable: false, ephemeral: 'read' })
  })
  it('the answer lists rows with no value field and refuses one', () => {
    const row = {
      name: 'WEATHER_API_KEY',
      agent: 'General',
      agent_key: 'general',
      label: 'Weather key',
      saved_at: base.ts,
      path: '/home/alex/k',
    }
    const ans = {
      v: 1,
      id: '01JBF3V7Q8K2M4N6P8R0S2T47D',
      ts: base.ts,
      type: 'secret.keys_result',
      request_id: keys.request_id,
      ok: true,
      keys: [row],
    }
    expect(parseFrame(ans, { direction: 'relay_to_app' }).ok).toBe(true)
    expect(parseFrame({ ...ans, keys: [{ ...row, value: FAKE }] }, { direction: 'relay_to_app' }).ok).toBe(false)
  })
})
