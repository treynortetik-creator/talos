// A thread's own plugin list (`threads.<id>.plugins`, name@marketplace keys): read tolerantly, written strictly, proposable by the thread's own
// session for its own thread only, and part of the settings the agent is told about. The supervisor's side (the launch merge) is in the bridge tests.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  agentConfigPatch,
  resolveConfigChanges,
  riskOfPath,
  sessionFieldsIssue,
  THREAD_FIELD_RULES,
} from '../src/index.ts'
import { OWN_THREAD_FIELDS } from '../src/settings-skill.ts'

const trip = (extra: Record<string, unknown> = {}) => ({
  id: 'trip',
  name: 'Trip',
  kind: 'agent',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
  session_opts: { cwd: '/home/alex/trip', model: 'sonnet' },
  ...extra,
})
const withTrip = (extra: Record<string, unknown> = {}) =>
  AgentConfig.parse({ ...defaultConfig, threads: [...defaultConfig.threads, trip(extra)] })
const path = 'threads.trip.plugins'
const threadOf = (c: ReturnType<typeof withTrip>, id: string) => c.threads.find((t) => t.id === id)

describe('Thread.plugins as read', () => {
  it('a good list stands, and a thread without one has none', () => {
    expect(threadOf(withTrip({ plugins: ['notes@market', 'a.b@m-2'] }), 'trip')?.plugins).toEqual([
      'notes@market',
      'a.b@m-2',
    ])
    expect(threadOf(withTrip(), 'trip')?.plugins).toBeUndefined()
  })
  it('a bad list reads as none and costs no other field (a hand edit never stops the config loading)', () => {
    for (const bad of ['notes@market', ['notes'], ['a b@c'], [1], [{}], 7, { a: 1 }, Array(33).fill('a@b')]) {
      const t = threadOf(withTrip({ plugins: bad }), 'trip')
      expect(t?.plugins, JSON.stringify(bad)).toBeUndefined()
      expect(t).toMatchObject({ name: 'Trip', session: 'dedicated', session_opts: { cwd: '/home/alex/trip' } })
    }
  })
})

describe('plugins as written', () => {
  it('a config write is refused for a list that is not name@marketplace keys', () => {
    const ok = [trip({ plugins: ['notes@market'] })]
    expect(sessionFieldsIssue({ threads: ok })).toBeNull()
    expect(sessionFieldsIssue({ threads: [trip({ plugins: [] })] })).toBeNull()
    for (const bad of ['notes@market', ['notes'], ['x;rm@m'], [1], Array(33).fill('a@b')])
      expect(sessionFieldsIssue({ threads: [trip({ plugins: bad })] }), JSON.stringify(bad)).toMatch(/trip.*plugins/)
  })
})

describe('threads.<id>.plugins through config_propose', () => {
  const c = withTrip({ plugins: ['old@market'] })
  it('is a thread field, high (what a session can reach, like its MCP list), and one the thread may change on its own thread', () => {
    expect(THREAD_FIELD_RULES.plugins.risk).toBe('high')
    expect(riskOfPath(path)).toBe('high')
    expect(OWN_THREAD_FIELDS).toContain('plugins')
  })
  it('reads the old list, takes keys, and writes only that key', () => {
    const r = resolveConfigChanges([{ path, value: ['notes@market', 'old@market'] }], c)
    expect(r).toEqual({ ok: true, changes: [{ path, old: ['old@market'], new: ['notes@market', 'old@market'] }] })
    const patch = agentConfigPatch([{ path, new: ['notes@market'] }], c)
    const t = (patch.threads as Array<Record<string, unknown>>).find((x) => x.id === 'trip')
    expect(t).toMatchObject({ plugins: ['notes@market'], session_opts: { cwd: '/home/alex/trip', model: 'sonnet' } })
  })
  it('an empty list clears the key; a thread with none reads []', () => {
    const patch = agentConfigPatch([{ path, new: [] }], c)
    const t = (patch.threads as Array<Record<string, unknown>>).find((x) => x.id === 'trip')
    expect(t?.plugins ?? null).toBeNull()
    const r = resolveConfigChanges([{ path, value: ['a@b'] }], withTrip())
    expect(r.ok && r.changes[0]?.old).toEqual([])
  })
  it('refuses what is not a list of plugin keys, and a list that is too long', () => {
    for (const bad of ['notes@market', ['notes'], ['a b@c'], [1], null, Array(33).fill('a@b')])
      expect(resolveConfigChanges([{ path, value: bad }], c).ok, JSON.stringify(bad)).toBe(false)
  })
  it('a thread session may set its own thread’s list and no other thread’s', () => {
    expect(resolveConfigChanges([{ path, value: ['notes@market'] }], c, { thread: 'trip' }).ok).toBe(true)
    const other = resolveConfigChanges([{ path, value: ['notes@market'] }], c, { thread: 'general' })
    expect(other.ok).toBe(false)
  })
})
