// @vitest-environment node
// What /share signs must be something the app can sign and the Mac can read, whatever was shared.
import { createDeviceKey, ShareContent, signOwnerFrame } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { normalizeMaterial } from '../../src/features/share/material.ts'

const POST = `https://example.com/post/${'\u6587\u7ae0'.repeat(150)}`

it('a link that grows past the limit when canonical is kept as text', () => {
  for (const m of [{ text: POST }, { url: POST }]) {
    const { content } = normalizeMaterial({ ...m, files: [] })
    expect(ShareContent.safeParse(content).success).toBe(true)
    expect(content).toEqual({ text: POST })
  }
})

it('a cut never ends on half an emoji, which cannot be signed', async () => {
  const k = await createDeviceKey()
  for (const m of [
    { text: `${'x'.repeat(31_999)}\u{1f600}tail` },
    { text: 'a', title: `${'x'.repeat(299)}\u{1f600}tail` },
  ]) {
    const { content } = normalizeMaterial({ ...m, files: [] })
    await expect(
      signOwnerFrame({ type: 'message', device_id: k.deviceId, share_content: content }, k.privateKey),
    ).resolves.toBeTruthy()
  }
})
