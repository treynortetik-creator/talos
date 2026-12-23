import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { newWebhookSecret, signStandard } from '../../src/standard-webhooks.ts'
import { conn, fixture, raw, stable } from '../wp3/helpers.ts'

const gcal = getIntegration('gcal')

function signHeaders(secret: string, body: string) {
  return signStandard({ secret, id: 'msg_1', timestampS: Math.floor(Date.now() / 1000), body })
}

describe('gcal module', () => {
  it('verifies Standard Webhooks and rejects a tampered body', () => {
    const body = fixture('gcal/fixtures/batch.json')
    const secret = newWebhookSecret()
    const hdr = { ...JSON.parse(JSON.stringify({})), ...signHeaders(secret, body) }
    expect(
      gcal.verify(
        { headers: hdr, rawBody: new TextEncoder().encode(body), url: 'u', now: Date.now() },
        { secrets: [secret], extra: {} },
      ),
    ).toMatchObject({ ok: true })
    expect(
      gcal.verify(
        { headers: hdr, rawBody: new TextEncoder().encode(`${body} `), url: 'u', now: Date.now() },
        { secrets: [secret], extra: {} },
      ),
    ).toMatchObject({ ok: false })
  })
  it('normalizes the fixture (invite, changed, starting, cancelled; a bad key is skipped)', async () => {
    const events = await gcal.normalize(raw(fixture('gcal/fixtures/batch.json')), conn({ integration: 'gcal' }))
    expect(events.map((e) => e.kind)).toEqual(['gcal.invite', 'gcal.changed', 'gcal.starting', 'gcal.cancelled'])
    expect(events[3]?.title).toBe('An event was cancelled')
    expect(stable(events)).toMatchSnapshot()
    for (const e of events) expect(NormalizedEvent.safeParse(e).success).toBe(true)
  })
})
