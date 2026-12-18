// The whole message text (`body`, #2060) travels with the event: stored sealed, sent to the Mac on the hook.event frame,
// and kept off everything the apps and the digest show. A module that sends no body (an older one) works as before.
import { createHmac } from 'node:crypto'
import type { IntegrationModule } from '@talos-app/integrations'
import { HookEventFrame } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { fakeWork, framesOf, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const LONG = `start ${'long text '.repeat(300)}the very end`

/** The fake work source, with the body a long message carries (`withBody`) or without one. */
function source(withBody: boolean): IntegrationModule {
  const base = fakeWork('slack')
  return {
    ...base,
    normalize: async (raw, conn) =>
      (await base.normalize(raw, conn)).map((e) => ({
        ...e,
        ...(withBody ? { body: LONG } : {}),
        summary: 'start of a long text',
      })),
  }
}

const work = (withBody: boolean, quiet = false) =>
  setup({
    modules: { slack: source(withBody) },
    config: (c) => {
      if (quiet) {
        c.quiet_window = { start: '22:00', end: '07:00' }
        c.timezone = 'UTC'
      }
      c.threads.push({
        id: 'work',
        name: 'Work',
        icon: 'briefcase',
        kind: 'fixed',
        order: 5,
        notify: 'all',
        archived: false,
        created_at: '2031-01-01T00:00:00.000Z',
      })
      c.work.thread = 'work'
      c.work.enabled = ['slack']
      c.work.retention = 'buffer'
    },
  })

describe('event body through the relay', () => {
  it('reaches the Mac whole and stays off the apps', async () => {
    const s = work(true)
    const c = await s.create('slack')
    await s.send('slack', c.id, c.secret, { title: 't', id: 'b1' })
    await s.drain()
    const toMac = framesOf(s.f.bus.toBridgeLog, 'hook.event')
    expect(toMac).toHaveLength(1)
    expect(toMac[0]?.event.body).toBe(LONG)
    expect(HookEventFrame.safeParse(toMac[0]).success).toBe(true)
    expect(s.eventBodies()[0]?.body).toBe(LONG) // sealed row keeps it
    // the apps: the live frame, the list API and the stored item show the short summary only
    expect(JSON.stringify(s.f.bus.toAppsLog)).not.toContain('the very end')
    const list = JSON.stringify(await (await s.api('GET', '/api/inbox?tab=priority')).json())
    expect(list).toContain('start of a long text')
    expect(list).not.toContain('the very end')
  })

  it('a module with no body works as it did: no body anywhere', async () => {
    const s = work(false)
    const c = await s.create('slack')
    await s.send('slack', c.id, c.secret, { title: 't', id: 'b2' })
    await s.drain()
    const toMac = framesOf(s.f.bus.toBridgeLog, 'hook.event')
    expect(toMac).toHaveLength(1)
    expect('body' in (toMac[0]?.event ?? {})).toBe(false)
  })

  it('the quiet-window digest lists titles only: no body in it', async () => {
    const s = work(true, true)
    const c = await s.create('slack')
    s.f.clock.set(Date.parse('2031-03-04T23:00:00Z'))
    await s.send('slack', c.id, c.secret, { title: 'night', id: 'b4' })
    await s.drain()
    s.f.clock.set(Date.parse('2031-03-05T07:00:00Z'))
    await s.tick()
    const digests = framesOf(s.f.bus.toBridgeLog, 'hook.digest')
    expect(digests).toHaveLength(1)
    expect(JSON.stringify(digests[0])).not.toContain('the very end')
    expect(digests[0]?.events).toHaveLength(1)
  })

  it('a real Slack DM of 3,000 characters goes from the signed delivery to the Mac whole, and to the apps as the summary', async () => {
    const SIGNING = '0123456789abcdef0123456789abcdef'
    const s = setup({
      random: () => 0,
      config: (c) => {
        c.threads.push({
          id: 'work',
          name: 'Work',
          icon: 'briefcase',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2031-01-01T00:00:00.000Z',
        })
        c.work.thread = 'work'
        c.work.enabled = ['slack']
        c.work.retention = 'buffer'
      },
    })
    const conn = await s.create('slack', { fields: { signing_secret: SIGNING } })
    const text = `please read this ${'and then act on it '.repeat(160)}the last words`
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T0EXAMPLE',
      api_app_id: 'A0EXAMPLE',
      event_id: 'Ev0LONGDM1',
      authorizations: [{ user_id: 'U0OWNER', is_bot: false }],
      event: {
        type: 'message',
        channel: 'D0EXAMPLE',
        channel_type: 'im',
        user: 'U0PERSON1',
        text,
        ts: '1761660000.000001',
      },
    })
    const ts = String(Math.floor(s.f.clock.now() / 1000))
    const res = await s.post('slack', conn.id, body, {
      'content-type': 'application/json',
      'x-slack-signature': `v0=${createHmac('sha256', SIGNING).update(`v0:${ts}:${body}`).digest('hex')}`,
      'x-slack-request-timestamp': ts,
    })
    expect(res.status).toBe(200)
    await s.drain()
    const toMac = framesOf(s.f.bus.toBridgeLog, 'hook.event')
    expect(toMac).toHaveLength(1)
    expect(toMac[0]?.event.body).toContain('the last words')
    expect(toMac[0]?.event.summary.length).toBeLessThanOrEqual(280)
    expect(JSON.stringify(s.f.bus.toAppsLog)).not.toContain('the last words')
  })
})
