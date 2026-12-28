import { createDeviceKey, type DeviceKey, newUlid, signOwnerFrame } from '@talos-app/protocol'
import type { RelayServices } from '../../src/services.ts'
import { ORIGIN } from './harness.ts'

export async function ownerDevice({ db }: RelayServices) {
  const dev = await createDeviceKey()
  db.prepare(
    'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
  ).run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  return dev
}
export const owner = (dev: DeviceKey) => ({
  'X-Test-Session': dev.deviceId,
  Origin: ORIGIN,
  'X-Talos-CSRF': '1',
  'content-type': 'application/json',
})
export const action = (
  s: RelayServices,
  dev: DeviceKey,
  page_id: string,
  type: string,
  fields: Record<string, unknown> = {},
  signer = dev,
) =>
  signOwnerFrame(
    {
      v: 1,
      type,
      device_id: dev.deviceId,
      page_id,
      ts: new Date(s.clock.now()).toISOString(),
      nonce: newUlid().toLowerCase(),
      ...fields,
    },
    signer.privateKey,
  )
