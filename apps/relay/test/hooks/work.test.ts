import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { fakeWork, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const withWork = () =>
  setup({
    modules: { slack: fakeWork('slack') },
    config: (c) => {
      c.threads.push({
        id: 'work',
        name: 'Work',
        icon: 'briefcase',
        kind: 'fixed',
        order: 5,
        notify: 'all',
        archived: false,
        created_at: '2026-10-28T00:00:00.000Z',
      })
      c.work.thread = 'work'
      c.work.enabled = ['slack']
      c.work.retention = 'passthrough'
    },
  })
describe('work gating', () => {
  it('a hook for a work system that was switched off is 403 and nothing is stored', async () => {
    const s = withWork()
    const { id, secret } = await s.create('slack')
    s.config((c) => {
      c.work.enabled = []
    })
    const res = await s.send('slack', id, secret, { title: 'x' })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'integration_disabled' })
    await s.drain()
    for (const t of ['hooks_events', 'hooks_inbound', 'hooks_dedup', 'hooks_deliveries']) expect(s.count(t), t).toBe(0)
    expect(s.f.bus.toBridgeLog).toHaveLength(0)
  })

  it('WORK_INTEGRATIONS=off is a hard kill even when the config enables it', async () => {
    const s = setup({
      env: { WORK_INTEGRATIONS: 'off' },
      modules: { slack: fakeWork('slack') },
      config: (c) => {
        c.work.enabled = ['slack']
      },
    })
    expect((await s.api('POST', '/api/connections', { integration: 'slack', name: 'x' })).status).toBe(403)
    // and an existing connection is dead too
    const s2 = withWork()
    const { id, secret } = await s2.create('slack')
    s2.f.services.env.WORK_INTEGRATIONS = 'off'
    expect((await s2.send('slack', id, secret, { title: 'x' })).status).toBe(403)
    expect(s2.count('hooks_events')).toBe(0)
  })
})
