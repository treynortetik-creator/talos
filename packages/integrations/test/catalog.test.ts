import { IntegrationId } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { getIntegration } from '../src/index.ts'

describe('integration catalog (seam)', () => {
  it('every module refuses a delivery with no headers, whether or not it has a secret', async () => {
    const req = { headers: {}, rawBody: new Uint8Array(), url: 'https://relay.example.com/hook/x/y', now: 0 }
    for (const id of IntegrationId.options) {
      const m = getIntegration(id)
      for (const secrets of [['s'], []]) {
        const r = await m.verify(req, { secrets, extra: {} })
        expect(r.ok, `${id} with ${secrets.length} secret(s)`).toBe(false)
      }
    }
  })
})
