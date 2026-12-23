import { IntegrationId } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { getIntegration, listSetupSpecs } from '../src/index.ts'

describe('integration catalog (seam)', () => {
  it('work sources are the five in spec 7.5, plus the Heartbeat work switch, and route to the work thread', () => {
    const work = listSetupSpecs()
      .filter((s) => s.category === 'work')
      .map((s) => s.id)
      .sort()
    expect(work).toEqual(['gmail_work', 'heartbeat', 'jira', 'salesforce', 'slack', 'zoom'])
    for (const s of listSetupSpecs()) expect(s.default_thread).toBe(s.category === 'work' ? 'work' : 'inbox')
  })
  it('every module refuses a delivery with no headers, whether or not it has a secret, and none is a stub', async () => {
    const req = { headers: {}, rawBody: new Uint8Array(), url: 'https://relay.example.com/hook/x/y', now: 0 }
    for (const id of IntegrationId.options) {
      const m = getIntegration(id)
      for (const secrets of [['s'], []]) {
        const r = await m.verify(req, { secrets, extra: {} })
        expect(r.ok, `${id} with ${secrets.length} secret(s)`).toBe(false)
        expect(r, id).not.toEqual({ ok: false, reason: 'not_implemented' })
      }
    }
    // One reason pinned, so "refused" cannot hide a crash turned into a refusal.
    expect(await getIntegration('linear').verify(req, { secrets: ['s'], extra: {} })).toEqual({
      ok: false,
      reason: 'missing_header',
    })
  })
})
