// Bughunt findings for the webhook intake (spec 5.4 rate-limit table, 7.1 pipeline, 7.5 work retention). Every test drives
// the REAL relay (startRelay, real auth, real hooks module) over real HTTP and FAILS on main at the time of writing.
import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../src/auth/contract.ts'
import { runtimeOf } from '../src/core/runtime.ts'
import { idle, runtimeFor, tick } from '../src/hooks/index.ts'
import { type BugRelay, startBugRelay } from './bughunt-hooks-harness.ts'

vi.setConfig({ testTimeout: 120_000 })

let r: BugRelay | null = null
afterEach(async () => {
  await r?.stop()
  r = null
  resetAuthImplementation()
})

const SLACK_SECRET = 'a'.repeat(32)

function slackHeaders(nowMs: number, body: string): Record<string, string> {
  const ts = Math.floor(nowMs / 1000)
  return {
    'x-slack-request-timestamp': String(ts),
    'x-slack-signature': `v0=${createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${body}`).digest('hex')}`,
  }
}

function slackDm(i: number, text = `hi ${i}`): string {
  return JSON.stringify({
    type: 'event_callback',
    event_id: `Ev${i}`,
    team_id: 'T1',
    event: { type: 'message', channel: 'D1', channel_type: 'im', user: 'U2', text, ts: `${i}.0001` },
  })
}

async function slackConnection(rr: BugRelay): Promise<{ id: string }> {
  rr.setConfig((c) => {
    c.work.enabled = ['slack']
  })
  const res = await rr.api('POST', '/api/connections', {
    integration: 'slack',
    name: 'Slack',
    fields: { signing_secret: SLACK_SECRET },
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string }
}

describe('bughunt: webhook intake', () => {
  it('BH-H3b (re-check): a passthrough work event the Mac ACKED leaves nothing on the relay ("nothing is kept once it reaches your Mac")', async () => {
    r = await startBugRelay()
    const conn = await slackConnection(r)
    const body = slackDm(2, 'WORKONLY-delivered-secret')
    const res = await r.hook(`/hook/slack/${conn.id}`, { body, headers: slackHeaders(r.now(), body) })
    expect(res.status).toBe(200)
    const rt = runtimeFor(r.relay.services)
    await idle(rt)
    const db = r.relay.services.db
    const row = db.prepare('select bridge_frame_id from hooks_events').get() as { bridge_frame_id: string | null }
    // What a live bridge's `ack{ref}` does: the hub dispatches it to the hooks module, which marks the event delivered.
    const hub = runtimeOf(r.relay.services).hub
    const ack = {
      v: 1,
      type: 'ack',
      id: '01JBF3V7Q8K2M4N6P8R0S2T4V6',
      ts: new Date(r.now()).toISOString(),
      ref: row.bridge_frame_id,
    }
    await hub.runBridgeHandlers('k', ack as never, ack)
    // The ack itself purges the relay's copy (the row is gone, not merely stamped delivered).
    expect((db.prepare('select count(*) n from hooks_events').get() as { n: number }).n).toBe(0)
    expect(JSON.stringify(runtimeOf(r.relay.services).store.appEventsAfter(0, 1000))).not.toContain(
      'WORKONLY-delivered-secret',
    )
    r.skew.ms += 61 * 60_000
    await tick(rt)
    const store = runtimeOf(r.relay.services).store
    const inAppBuffer = JSON.stringify(store.appEventsAfter(0, 1000)).includes('WORKONLY-delivered-secret')
    const hooksRows = (db.prepare('select count(*) n from hooks_events').get() as { n: number }).n
    expect({ inAppBuffer, hooksRows }).toEqual({ inAppBuffer: false, hooksRows: 0 })
  })
})
