// The relay's rows of act-device certificates (protocol act-device.ts): what a phone's Secure Enclave key signs card
// Approves under. One per phone, a later one replaces it; nothing here expires.
import type { Store } from './store.ts'

export function putActDevice(store: Store, deviceId: string, actPub: string, certJson: string, now: number): void {
  store.db
    .prepare(
      `insert into core_native_act_devices (device_id, act_pub, cert_json, created_at) values (?, ?, ?, ?)
       on conflict(device_id) do update set act_pub = excluded.act_pub, cert_json = excluded.cert_json,
         created_at = excluded.created_at`,
    )
    .run(deviceId, actPub, certJson, now)
}

/** The certificate of a device the Mac still trusts: revoking the device is what turns it off. */
export function actDevice(store: Store, deviceId: string): { actPub: string; certJson: string } | null {
  const r = store.db
    .prepare(
      `select a.act_pub, a.cert_json from core_native_act_devices a
       join auth_devices d on d.id = a.device_id and d.pinned = 1 and d.revoked = 0
       where a.device_id = ?`,
    )
    .get(deviceId) as { act_pub: string; cert_json: string } | undefined
  return r ? { actPub: r.act_pub, certJson: r.cert_json } : null
}
