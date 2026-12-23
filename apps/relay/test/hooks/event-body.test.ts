// The whole message text (`body`, #2060) travels with the event: stored sealed, sent to the Mac on the hook.event frame,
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
        ...(withBody ? { body: LONG, body_info: { full_at: 'Slack, the full place', cut_at: 4000 } } : {}),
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
    expect(toMac[0]?.event.body_info).toEqual({ full_at: 'Slack, the full place', cut_at: 4000 })
    expect(s.eventBodies()[0]?.body).toBe(LONG) // sealed row keeps it
    // the apps: the live frame, the list API and the stored item show the short summary only
    expect(JSON.stringify(s.f.bus.toAppsLog)).not.toContain('the very end')
    expect(JSON.stringify(s.f.bus.toAppsLog)).not.toContain('the full place')
    const list = JSON.stringify(await (await s.api('GET', '/api/inbox?tab=priority')).json())
    expect(list).toContain('start of a long text')
    expect(list).not.toContain('the very end')
    expect(list).not.toContain('the full place')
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
})
