// Writes packages/protocol/fixtures/act-device/vectors.json: a device key, a notification grant, an act-device certificate
// and one card Approve signed with the certified key, plus frames every verifier must refuse. The keys are throwaway software
// keys made here; only the certified one's private half is written, for the Swift signing test (a real phone's act key
// stays in its Secure Enclave). The TypeScript test and the phone's
// Swift test read the same file. Run: `node scripts/gen-act-device-vectors.ts`.
import { mkdirSync, writeFileSync } from 'node:fs'
import {
  actCardSigningInput,
  cardNotice,
  createDeviceKey,
  createPhoneKeys,
  shownHash,
  signActDeviceCert,
  signNativeAct,
  signNativeGrant,
} from '../packages/protocol/src/index.ts'

const NOW = Date.parse('2026-11-01T18:00:00.000Z')
const TS = new Date(NOW).toISOString()
const dev = await createDeviceKey()
const otherDev = await createDeviceKey()
const phone = await createPhoneKeys()
const enclave = await createPhoneKeys()
const grant = await signNativeGrant({
  deviceId: dev.deviceId,
  devicePrivateKey: dev.privateKey,
  encPub: phone.encPub,
  actPub: phone.actPub,
  nowMs: NOW,
})
const certArgs = { deviceId: dev.deviceId, devicePrivateKey: dev.privateKey, actPub: enclave.actPub, nowMs: NOW }
const cert = await signActDeviceCert(certArgs)
const notice = cardNotice({
  kind: 'email',
  title: 'Send the weekly note?',
  summary: 'To the whole team',
  destination: [{ label: 'To', value: 'alex@example.com' }],
  body: 'Here is the week in five lines.',
  fields: [],
  primary_label: 'Send',
  attachments: [],
} as never)
const body = {
  a: 'approve' as const,
  card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V7',
  payload_hash: `sha256:${'a'.repeat(64)}`,
  shown: shownHash(notice.text, 'General'),
  shown_v: '3' as const,
}
const ID = '01JBF3V7Q8K2M4N6P8R0S2T4V9'
const sign = (over: Partial<Parameters<typeof signNativeAct>[0]> = {}) =>
  signNativeAct({
    deviceId: dev.deviceId,
    id: ID,
    ts: TS,
    grant,
    body,
    cert,
    actPrivateKey: enclave.act.privateKey,
    ...over,
  })
const frame = await sign()
const forged = await signActDeviceCert({ ...certArgs, devicePrivateKey: otherDev.privateKey })
const foreign = await signActDeviceCert({
  deviceId: otherDev.deviceId,
  devicePrivateKey: otherDev.privateKey,
  actPub: enclave.actPub,
  nowMs: NOW,
})
const reusedKey = await signActDeviceCert({ ...certArgs, actPub: phone.actPub })
const { cert: _cert, ...stripped } = frame
// A signature over the notification key's string, made with the certified key: the domains must not be interchangeable.
const grantDomain = { ...(await sign({ cert: undefined })), cert: JSON.stringify(cert) }

const rejects = [
  {
    name: 'a certificate changed after it was signed',
    reason: 'bad_cert',
    frame: { ...frame, cert: JSON.stringify({ ...cert, act_pub: phone.actPub }) },
  },
  { name: 'a certificate signed by another key', reason: 'bad_cert', frame: await sign({ cert: forged }) },
  { name: 'another device’s certificate', reason: 'bad_cert', frame: await sign({ cert: foreign }) },
  { name: 'a certificate that is not JSON', reason: 'bad_cert', frame: { ...frame, cert: 'nope' } },
  {
    name: 'a certificate naming the notification key',
    reason: 'cert_mismatch',
    frame: await sign({ cert: reusedKey, actPrivateKey: phone.act.privateKey }),
  },
  {
    name: 'signed by the notification key, not the certified one',
    reason: 'bad_act_signature',
    frame: await sign({ actPrivateKey: phone.act.privateKey }),
  },
  { name: 'the notification-key signing string', reason: 'bad_act_signature', frame: grantDomain },
  { name: 'the certificate stripped off', reason: 'bad_act_signature', frame: stripped },
  {
    name: 'another card’s id in the body',
    reason: 'bad_act_signature',
    frame: { ...frame, body: frame.body.replace('R0S2T4V7', 'R0S2T4V8') },
  },
  { name: 'a Reply', reason: 'scope', frame: await sign({ body: { a: 'reply', thread_id: 'general', text: 'hi' } }) },
]

mkdirSync(new URL('../packages/protocol/fixtures/act-device/', import.meta.url), { recursive: true })
writeFileSync(
  new URL('../packages/protocol/fixtures/act-device/vectors.json', import.meta.url),
  `${JSON.stringify(
    {
      now: TS,
      device_pub: dev.publicJwk,
      device_id: dev.deviceId,
      act_pub: enclave.actPub,
      // the throwaway certified key itself, so the phone's Swift signer can sign a frame this side then checks
      act_priv_d: (await globalThis.crypto.subtle.exportKey('jwk', enclave.act.privateKey)).d,
      cert_json: JSON.stringify(cert),
      grant_json: JSON.stringify(grant),
      signing_input: actCardSigningInput({
        device_id: dev.deviceId,
        id: ID,
        ts: TS,
        grant_osig: grant.osig,
        cert_osig: cert.osig,
        body: frame.body,
      }),
      frame,
      rejects,
    },
    null,
    2,
  )}\n`,
)
