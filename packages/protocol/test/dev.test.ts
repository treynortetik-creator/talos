// The Developer page's table (dev.ts) and the per-thread idle_park_min the agent may now change (Pantheon 2026-11-15).
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig, agentConfigPatch, resolveConfigChanges } from '../src/index.ts'

const config = AgentConfig.parse(defaultConfig)

describe('the Developer rows', () => {
  it('a garbled dev section reads as the guard on, never off', () => {
    for (const dev of [null, 'off', { thread_fence: 'false' }, { thread_fence: 0 }, []])
      expect(AgentConfig.parse({ ...defaultConfig, dev }).dev.thread_fence).toBe(true)
    expect(AgentConfig.parse({ ...defaultConfig, dev: { thread_fence: false } }).dev.thread_fence).toBe(false)
  })
  it('turning the fence off is a change the agent may propose (the service decides: asked and unlocked, or a card)', () => {
    expect(resolveConfigChanges([{ path: 'dev.thread_fence', value: false }], config)).toEqual({
      ok: true,
      changes: [{ path: 'dev.thread_fence', old: true, new: false }],
    })
    expect(agentConfigPatch([{ path: 'dev.thread_fence', new: false }], config)).toEqual({
      dev: { thread_fence: false },
    })
    // a thread session may only change its own thread: never the fence
    const r = resolveConfigChanges([{ path: 'dev.thread_fence', value: false }], config, { thread: 'general' })
    expect(r.ok).toBe(false)
  })
})

describe('threads.<id>.idle_park_min', () => {
  const withTrip = AgentConfig.parse({
    ...defaultConfig,
    threads: [
      ...defaultConfig.threads,
      {
        id: 'trip',
        name: 'Trip',
        kind: 'agent',
        order: 5,
        notify: 'all',
        archived: false,
        created_at: '2026-10-28T00:00:00.000Z',
        session: 'dedicated',
        session_opts: { cwd: '/home/alex/trip', model: 'sonnet', idle_park_min: 30, mcp_allow: ['github'] },
      },
    ],
  })
  it("a thread session may set its own thread's, and no other's", () => {
    expect(
      resolveConfigChanges([{ path: 'threads.trip.idle_park_min', value: 60 }], withTrip, { thread: 'trip' }).ok,
    ).toBe(true)
    expect(
      resolveConfigChanges([{ path: 'threads.trip.idle_park_min', value: 60 }], withTrip, { thread: 'general' }).ok,
    ).toBe(false)
  })
})
