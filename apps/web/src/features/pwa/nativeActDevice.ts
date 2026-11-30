// The act-device key (protocol act-device.ts): what lets Approve on a notification work for every card. The shell makes one
// key in the iPhone's Secure Enclave; this page's device key signs its public half once; the relay keeps that certificate
// and the shell keeps the same bytes. Nothing here expires or rotates. Quiet throughout: without it a card's Approve opens
// the app, as before, and the next open tries again.
import type { TalosClient } from '../../lib/client.ts'
import { createHttp, type Http } from '../../lib/http.ts'
import { actDeviceKey, storeActCert } from '../../lib/nativePush.ts'

type Deps = { client: TalosClient; http?: Http; scope?: unknown; now?: () => Date }
type Status = { cert_osig?: string; bridge?: boolean }

export async function ensureActDevice(d: Deps, stillOn: () => boolean = () => true): Promise<void> {
  const scope = d.scope ?? globalThis
  const http = d.http ?? createHttp()
  try {
    // An older relay answers 404; a Mac that cannot check a certificate would refuse every tap signed with one.
    const st = await http.get<Status>('/api/push/act-device')
    if (!st.bridge || !stillOn()) return
    const key = await actDeviceKey(scope)
    if (!key) return
    // Both sides must hold the very same certificate: the relay refuses a tap under any other, and two certificates for one
    // key differ only in their signature.
    if (key.certOsig !== undefined && key.certOsig === st.cert_osig) return
    if (!stillOn()) return
    const nonce = crypto.randomUUID().replaceAll('-', '')
    const cert = await d.client.signOwnerFrame({
      v: 1,
      type: 'native.act_device',
      act_pub: key.actPub,
      ts: (d.now?.() ?? new Date()).toISOString(),
      nonce,
    })
    if (!stillOn()) return
    await http.json('POST', '/api/push/act-device', cert)
    if (stillOn()) await storeActCert(JSON.stringify(cert), scope)
  } catch {
    /* the next open tries again */
  }
}
