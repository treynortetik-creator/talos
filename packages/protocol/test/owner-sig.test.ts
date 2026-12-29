import { describe, expect, it } from 'vitest'
import { createDeviceKey, deviceIdFromJwk, signOwnerFrame, verifyOwnerFrame } from '../src/index.ts'

const msg = (deviceId: string) => ({
  v: 1,
  type: 'message',
  id: '01JBF3V7Q8K2M4N6P8R0S2T4V6',
  ts: '2026-10-28T15:32:10.120Z',
  thread_id: 'general',
  client_msg_id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4V7',
  text: 'hi',
  attachments: [],
  device_id: deviceId,
})

describe('owner signatures', () => {
  it('creates a non-extractable private key and a stable device id', async () => {
    const k = await createDeviceKey()
    expect(k.privateKey.extractable).toBe(false)
    expect(k.deviceId).toMatch(/^d_[a-z2-7]{20}$/)
    expect(await deviceIdFromJwk(k.publicJwk)).toBe(k.deviceId)
    await expect(crypto.subtle.exportKey('jwk', k.privateKey)).rejects.toThrow()
  })

  it('fails when any signed field changes', async () => {
    const k = await createDeviceKey()
    const signed = await signOwnerFrame(msg(k.deviceId), k.privateKey)
    expect(await verifyOwnerFrame({ ...signed, text: 'hi!' }, k.publicJwk)).toBe(false)
    expect(await verifyOwnerFrame({ ...signed, thread_id: 'inbox' }, k.publicJwk)).toBe(false)
    expect(await verifyOwnerFrame({ ...signed, attachments: [{}] }, k.publicJwk)).toBe(false)
    expect(await verifyOwnerFrame({ ...signed, extra: 1 }, k.publicJwk)).toBe(false)
  })

  it('rejects a signature from another key and a device_id that is not the key', async () => {
    const a = await createDeviceKey()
    const b = await createDeviceKey()
    const signed = await signOwnerFrame(msg(a.deviceId), a.privateKey)
    expect(await verifyOwnerFrame(signed, b.publicJwk)).toBe(false)
    const liar = await signOwnerFrame(msg(b.deviceId), a.privateKey) // claims to be b, signed by a
    expect(await verifyOwnerFrame(liar, a.publicJwk)).toBe(false)
    expect(await verifyOwnerFrame(liar, b.publicJwk)).toBe(false)
  })
})

describe('M5: own __proto__ key is covered by the signature', () => {
  it('a signed frame with an extra own __proto__ key fails verification once the key changes or is added', async () => {
    const k = await createDeviceKey()
    const raw = JSON.parse(JSON.stringify(msg(k.deviceId)))
    const signed = await signOwnerFrame(raw, k.privateKey)
    const withProto = JSON.parse(`${JSON.stringify(signed).slice(0, -1)},"__proto__":{"x":1}}`)
    expect(Object.hasOwn(withProto, '__proto__')).toBe(true)
    expect(await verifyOwnerFrame(withProto, k.publicJwk)).toBe(false)
    // and a frame SIGNED with that key verifies, so the key really is part of the signing input
    const signedWithProto = await signOwnerFrame(
      JSON.parse(`${JSON.stringify(msg(k.deviceId)).slice(0, -1)},"__proto__":{"x":1}}`),
      k.privateKey,
    )
    expect(await verifyOwnerFrame(signedWithProto, k.publicJwk)).toBe(true)
    // Removing the signed key afterwards breaks the signature. (A computed `__proto__: undefined` would keep the key, so the
    // own property is deleted from a parsed copy instead.)
    const withoutKey = JSON.parse(JSON.stringify(signedWithProto))
    expect(Object.hasOwn(withoutKey, '__proto__')).toBe(true)
    Reflect.deleteProperty(withoutKey, '__proto__')
    expect(Object.hasOwn(withoutKey, '__proto__')).toBe(false)
    expect(await verifyOwnerFrame(withoutKey, k.publicJwk)).toBe(false)
  })
})
