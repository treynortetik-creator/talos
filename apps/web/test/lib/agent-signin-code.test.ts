// @vitest-environment node
import { bridgeKeyFingerprintFromB64, generateBridgeKey, signAgentSignIn } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { expect, it } from 'vitest'
import { loadMacKey, saveMacKey } from '../../src/lib/deviceKey.ts'
import { createSocketAgentSignIn } from '../../src/lib/socketAgentSignIn.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

it('a device that knows its Mac shows a sign-in code only when that Mac signed it for this very ask', async () => {
  const [mac, other] = [await generateBridgeKey(), await generateBridgeKey()]
  const storage = createMemoryStorage()
  const code = { agent: 'chatgpt', phase: 'code', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' }
  /** What the app makes of the answer; `lie`: what somebody on the way changes in it. */
  const look = (by = mac, lie = {}, ref?: string) =>
    createSocketAgentSignIn({
      macKey: () => loadMacKey(storage),
      ask: async (f) => {
        const answer = { ...code, request_id: String(f.request_id) }
        const sig = await signAgentSignIn(by.privateKey, { ...answer, request_id: ref ?? answer.request_id })
        return { ...mkFrame('agent.signin_result'), ...answer, pubkey: by.publicKeyB64, sig, ...lie }
      },
    }).status('chatgpt')
  const none = { phase: 'code', unproven: true }
  expect(await look(mac, { sig: undefined })).toEqual({ phase: 'code', url: code.url, code: code.code }) // paired before the key was kept
  await saveMacKey(storage, bridgeKeyFingerprintFromB64(mac.publicKeyB64))
  expect(await look()).toEqual({ phase: 'code', url: code.url, code: code.code })
  expect(await look(other)).toEqual(none)
  for (const lie of [{ code: 'EVIL-0000' }, { url: 'https://auth.openai.com/other' }, { sig: undefined }])
    expect(await look(mac, lie)).toEqual(none)
  expect(await look(mac, {}, 'an earlier ask')).toEqual(none)
})
