// m5/app-control: every settings row has a risk, the agent rule is on for the rows the owner listed, and thread operations
// (create, rename, topic, icon, alerts, own session, archive) are paths of config_propose with an old and a new value.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  type AgentConfigT,
  agentConfigPatch,
  resolveConfigChanges,
  riskOfChange,
  riskOfPath,
  verifyConfigPayload,
} from '../src/index.ts'

const thread = (id: string, kind: 'fixed' | 'agent' | 'system', extra: Record<string, unknown> = {}) => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  kind,
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})
const config = (extra: Record<string, unknown> = {}): AgentConfigT =>
  AgentConfig.parse({
    ...defaultConfig,
    threads: [
      ...defaultConfig.threads,
      thread('trip', 'agent', { name: 'Trip', topic: 'Flights and hotels' }),
      thread('garden', 'agent'),
    ],
    ...extra,
  })

describe('thread operations as proposals', () => {
  const cfg = config()
  const ok = (raw: unknown, c = cfg, opts?: { thread?: string }) => {
    const r = resolveConfigChanges(raw, c, opts)
    if (!r.ok) throw new Error(r.error)
    return r.changes
  }
  const refused = (raw: unknown, c = cfg, opts?: { thread?: string }) => {
    const r = resolveConfigChanges(raw, c, opts)
    expect(r.ok, JSON.stringify(raw)).toBe(false)
    return r.ok ? '' : r.error
  }

  it('archive: agent threads only, never the default thread; the old value is "not archived"', () => {
    expect(ok([{ path: 'threads.trip.archived', value: true }])[0]).toEqual({
      path: 'threads.trip.archived',
      old: false,
      new: true,
    })
    expect(refused([{ path: 'threads.general.archived', value: true }])).toMatch(/agent thread|default/)
    const asDefault = config({ default_thread: 'trip' })
    expect(refused([{ path: 'threads.trip.archived', value: true }], asDefault)).toMatch(/default thread/)
  })

  it('a thread session may touch its own thread only', () => {
    expect(ok([{ path: 'threads.trip.name', value: 'Travel' }], cfg, { thread: 'trip' })).toHaveLength(1)
    // never its own archiving, session, folder, model or MCP list (the thread-setup tests cover the rest)
    expect(refused([{ path: 'threads.trip.archived', value: true }], cfg, { thread: 'trip' })).toMatch(
      /thread's archived/,
    )
    expect(refused([{ path: 'threads.garden.name', value: 'Plants' }], cfg, { thread: 'trip' })).toMatch(/own thread/)
    expect(
      refused(
        [
          { path: 'threads.trip.name', value: 'Travel' },
          { path: 'threads.garden.name', value: 'Plants' },
        ],
        cfg,
        { thread: 'trip' },
      ),
    ).toMatch(/own thread/)
    expect(refused([{ path: 'timezone', value: 'Europe/Paris' }], cfg, { thread: 'trip' })).toMatch(/own thread/)
    expect(refused([{ path: 'threads.errands', value: { name: 'Errands' } }], cfg, { thread: 'trip' })).toMatch(
      /under it/,
    )
  })

  it('the patch for thread changes carries the whole threads list, so no other thread is lost', () => {
    const changes = ok([
      { path: 'threads.trip.name', value: 'Travel' },
      { path: 'threads.trip.topic', value: '' },
      { path: 'threads.garden.archived', value: true },
    ])
    const patch = agentConfigPatch(changes, cfg, '2026-11-09T10:00:00.000Z') as {
      threads: Array<Record<string, unknown>>
    }
    expect(patch.threads.map((t) => t.id)).toEqual(['general', 'inbox', 'trip', 'garden'])
    const trip = patch.threads.find((t) => t.id === 'trip')
    expect(trip?.name).toBe('Travel')
    expect(trip?.topic).toBeNull() // null clears the key in a threads patch
    expect(patch.threads.find((t) => t.id === 'garden')?.archived).toBe(true)
    expect(patch.threads.find((t) => t.id === 'general')?.name).toBe('General')
  })

  it('an approved change whose value or thread no longer allows it changes nothing', () => {
    const apply = (path: string, old: unknown, value: unknown) =>
      verifyConfigPayload({ v: 1, base_rev: 0, reason: 'x', changes: [{ path, old, new: value }] }, config())
    expect(apply('threads.trip.notify', 'all', 'needs_you').ok).toBe(true)
    expect(apply('threads.trip.notify', 'all', 'loud')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no longer a valid value/),
    })
    expect(apply('threads.trip.parent', null, 'trip')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/its own parent/),
    })
  })
})

describe('follow-ups from the review of ffd0e721', () => {
  const cfg = config()

  it('1. alerts off, or any alerts change on the default thread, is high; the rest stays low', () => {
    const risk = (path: string, value: unknown, c = cfg) => riskOfChange({ path, new: value }, c)
    expect(risk('threads.trip.notify', 'off')).toBe('high')
    expect(risk('threads.general.notify', 'needs_you')).toBe('high') // the default thread
    expect(risk('threads.trip.notify', 'needs_you')).toBe('low')
    expect(risk('threads.trip.notify', 'all')).toBe('low')
    expect(risk('threads.trip.notify', 'needs_you', config({ default_thread: 'trip' }))).toBe('high')
    expect(risk('threads.trip.name', 'Travel')).toBe('low')
    expect(risk('threads.trip.archived', true)).toBe('high')
    expect(risk('permission_relay', true)).toBeUndefined()
    // the static risk of the path is the base one
    expect(riskOfPath('threads.trip.notify')).toBe('low')
  })

  it('1b. setting or moving quiet hours is high, and so is the timezone; turning quiet hours off stays low', () => {
    const risk = (path: string, value: unknown, c = cfg) => riskOfChange({ path, new: value }, c)
    const quiet = config({ quiet_window: { start: '22:00', end: '07:00' } })
    expect(risk('quiet_window', { start: '00:00', end: '23:59' })).toBe('high')
    expect(risk('quiet_window', { start: '23:00', end: '06:00' }, quiet)).toBe('high')
    expect(risk('quiet_window', null, quiet)).toBe('low')
    // a zone moved first would make a later quiet-hours card land at other hours: the timezone is always a card
    expect(risk('timezone', 'Asia/Tokyo')).toBe('high')
    expect(risk('timezone', 'Asia/Tokyo', quiet)).toBe('high')
    expect(riskOfPath('quiet_window')).toBe('low')
  })
})
