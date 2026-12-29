// Subagent panel protocol (docs/SUBAGENTS.md, WP-A0): strict outbound rows and snapshots, the 64 KB frame cap and the
// bridge's trim order, the lenient engine parser, the agent_stop control, and the session.agents frame's place in the
// frame tables (not durable, not consumable, bridge -> relay -> app only).
import { describe, expect, it } from 'vitest'
import {
  type AgentRowT,
  type AgentsSnapshotT,
  canStopAgent,
  checkSessionControl,
  type SessionStateT,
} from '../src/index.ts'

const AT = '2026-10-30T12:00:00.000Z'
const NOW = Date.parse(AT)

const row = (over: Partial<AgentRowT> = {}): AgentRowT => ({
  id: 'a1',
  kind: 'subagent',
  type: 'Explore',
  title: 'research mods API',
  status: 'running',
  background: true,
  stoppable: true,
  recent: [],
  ...over,
})
const snap = (rows: AgentRowT[], over: Partial<AgentsSnapshotT> = {}): AgentsSnapshotT => ({
  session_id: 'sess_1',
  source: 'mod',
  can_stop: true,
  rows,
  at: AT,
  ...over,
})

describe('shared helpers', () => {
  const st = (
    caps: SessionStateT['capabilities'],
    source: SessionStateT['source'] = 'mod',
    session_id = 'sess_1',
  ): SessionStateT => ({ session_id, source, capabilities: caps, rate_limits: [], surfaces: [], at: AT })
  it('canStopAgent: can_stop snapshot of THIS session, row stoppable and live, a live mod state', () => {
    const s = snap([row(), row({ id: 'off', stoppable: false }), row({ id: 'done', status: 'completed' })])
    expect(canStopAgent(s, 'a1', st(['stop']))).toBe(true)
    expect(canStopAgent({ ...s, can_stop: false }, 'a1', st(['stop']))).toBe(false)
    expect(canStopAgent(s, 'a1', st(['stop'], 'hooks'))).toBe(false)
    expect(canStopAgent(s, 'a1', st([]))).toBe(false) // the bridge's "mod offline" state
    expect(canStopAgent(s, 'a1', st(['stop'], 'mod', 'sess_other'))).toBe(false) // a leftover from another session
    expect(canStopAgent(s, 'off', st(['stop']))).toBe(false)
    expect(canStopAgent(s, 'done', st(['stop']))).toBe(false)
    expect(canStopAgent(s, 'missing', st(['stop']))).toBe(false)
    expect(canStopAgent(undefined, 'a1', st(['stop']))).toBe(false)
    expect(canStopAgent(s, 'a1', undefined)).toBe(false)
  })
})

describe('the agent_stop control', () => {
  const state: SessionStateT = {
    session_id: 'sess_1',
    source: 'mod',
    capabilities: ['agents', 'agent_stop'],
    rate_limits: [],
    surfaces: [],
    at: AT,
  }
  const base = { now: NOW, state, inventory: undefined, allowedModels: [] as string[] }
  const agents = snap([row(), row({ id: 'done', status: 'completed', stoppable: false })])
  const tap = (agent_id?: string, extra: Record<string, unknown> = {}) => ({
    action: 'agent_stop' as const,
    ts: AT,
    ...(agent_id !== undefined ? { agent_id } : {}),
    ...extra,
  })

  it('refused without the capability, from a non-mod source, stale, or stopped at the Mac', () => {
    const noCap = { ...state, capabilities: ['agents' as const] }
    expect(checkSessionControl(tap('a1'), { ...base, state: noCap, agents })).toMatchObject({
      code: 'capability_missing',
    })
    expect(checkSessionControl(tap('a1'), { ...base, state: { ...state, source: 'hooks' }, agents })).toMatchObject({
      code: 'capability_missing',
    })
    expect(checkSessionControl(tap('a1'), { ...base, now: NOW + 121_000, agents })).toMatchObject({
      code: 'control_stale',
    })
    expect(
      checkSessionControl(tap('a1'), { ...base, state: { ...state, stopped_at_mac: true }, agents }),
    ).toMatchObject({
      code: 'stopped_at_mac',
    })
  })
  it('refused (agent_not_found) with no snapshot, an unknown id, an ended row, or another session', () => {
    expect(checkSessionControl(tap('a1'), base)).toMatchObject({ code: 'agent_not_found' })
    expect(checkSessionControl(tap('nope'), { ...base, agents })).toMatchObject({ code: 'agent_not_found' })
    expect(checkSessionControl(tap('done'), { ...base, agents })).toMatchObject({ code: 'agent_not_found' })
    expect(checkSessionControl(tap('a1'), { ...base, agents: { ...agents, session_id: 'sess_other' } })).toMatchObject({
      code: 'agent_not_found',
    })
    expect(checkSessionControl(tap('a1'), { ...base, agents: { ...agents, can_stop: false } })).toMatchObject({
      code: 'agent_not_found',
    })
    const unstoppable = snap([row({ stoppable: false })])
    expect(checkSessionControl(tap('a1'), { ...base, agents: unstoppable })).toMatchObject({ code: 'agent_not_found' })
  })
})
