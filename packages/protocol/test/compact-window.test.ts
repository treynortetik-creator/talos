// The per-thread "compact at" setting: session_opts.compact_window, null (unset) or 100000 to 1000000 tokens. Read: a bad value is
// unset and costs no other field. Written: a bad value is refused. An agent may propose it for its own thread (low risk).
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig, agentConfigPatch, resolveConfigChanges, ThreadSessionOpts } from '../src/index.ts'

const withTrip = (session_opts: Record<string, unknown>) =>
  AgentConfig.parse({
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
        session_opts,
      },
    ],
  })
const path = 'threads.trip.compact_window'

describe('compact_window as read', () => {
  it('a bad value reads as unset and costs no other field', () => {
    for (const bad of [5, 99999, 1000001, 400000.5, '400000', 'auto', {}]) {
      const o = ThreadSessionOpts.parse({
        cwd: '/home/alex/trip',
        model: 'sonnet',
        idle_park_min: 90,
        compact_window: bad,
      })
      expect(o.compact_window, String(bad)).toBeUndefined()
      expect(o).toMatchObject({ cwd: '/home/alex/trip', model: 'sonnet', idle_park_min: 90 })
    }
  })
})

describe('threads.<id>.compact_window through config_propose', () => {
  const c = withTrip({ cwd: '/home/alex/trip', model: 'sonnet', compact_window: 300000, mcp_allow: ['github'] })
  it('reads the old value, takes the range and null, and writes only that key', () => {
    expect(resolveConfigChanges([{ path, value: 400000 }], c)).toEqual({
      ok: true,
      changes: [{ path, old: 300000, new: 400000 }],
    })
    expect(resolveConfigChanges([{ path, value: null }], c).ok).toBe(true)
    const patch = agentConfigPatch([{ path, new: 400000 }], c)
    const trip = (patch.threads as Array<{ id: string; session_opts?: Record<string, unknown> }>).find(
      (t) => t.id === 'trip',
    )
    expect(trip?.session_opts).toMatchObject({
      cwd: '/home/alex/trip',
      model: 'sonnet',
      compact_window: 400000,
      mcp_allow: ['github'],
    })
  })
  it("a thread session may set its own thread's, and no other's", () => {
    expect(resolveConfigChanges([{ path, value: 400000 }], c, { thread: 'trip' }).ok).toBe(true)
    expect(resolveConfigChanges([{ path, value: 400000 }], c, { thread: 'general' }).ok).toBe(false)
  })
})
