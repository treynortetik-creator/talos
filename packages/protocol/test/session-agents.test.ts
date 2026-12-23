// Subagent panel protocol (docs/SUBAGENTS.md, WP-A0): strict outbound rows and snapshots, the 64 KB frame cap and the
// bridge's trim order, the lenient engine parser, the agent_stop control, and the session.agents frame's place in the
// frame tables (not durable, not consumable, bridge -> relay -> app only).
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AGENT_LIMITS,
  AgentRow,
  type AgentRowT,
  type AgentsSnapshotT,
  agentRowsFromEngine,
  agentsForSession,
  agentsSnapshotBytes,
  CappedAgentsSnapshot,
  canStopAgent,
  checkSessionControl,
  ModSyncRequest,
  markAgentsUnknown,
  parseFrame,
  ReadyFrame,
  SessionState,
  type SessionStateT,
  trimAgentsSnapshot,
  wireSessionState,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const AT = '2026-10-30T12:00:00.000Z'
const NOW = Date.parse(AT)
const iso = (ms: number) => new Date(ms).toISOString()
const env = (type: string) => ({ v: 1, type, id: '01JBF3V7Q8K2M4N6P8R0S2T4C0', ts: AT })
const owner = { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', osig: 'A'.repeat(86) }
const LS = String.fromCharCode(0x2028)
const RLO = String.fromCharCode(0x202e)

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
const fullRecent = (n: number = AGENT_LIMITS.recent, ch = 'y') =>
  Array.from({ length: n }, (_, i) => ({ at: iso(NOW - 60_000 + i), text: ch.repeat(AGENT_LIMITS.text) }))
/** The schema's worst case for plain ASCII: 50 rows, each with 8 recent lines of 160 characters. */
const worstCase = () =>
  snap(
    Array.from({ length: AGENT_LIMITS.rows }, (_, i) =>
      row({
        id: `a${i}`,
        title: 'x'.repeat(AGENT_LIMITS.text),
        activity: 'z'.repeat(AGENT_LIMITS.text),
        status: i % 2 ? 'completed' : 'running',
        started_at: iso(NOW - (100 - i) * 1000),
        ...(i % 2 ? { ended_at: iso(NOW - (50 - i) * 1000), stoppable: false } : {}),
        recent: fullRecent(),
      }),
    ),
  )

describe('models (outbound: strict)', () => {
  it('rejects control characters, line separators and bidi overrides in one-line text', () => {
    for (const bad of ['a\nb', 'a\tb', `a${LS}b`, `a${RLO}b`, 'a\u0007b'])
      expect(AgentRow.safeParse(row({ title: bad })).success, JSON.stringify(bad)).toBe(false)
    expect(AgentRow.safeParse(row({ recent: [{ at: AT, text: 'a\nb' }] })).success).toBe(false)
  })
})

describe('the 64 KB frame cap', () => {
  it('session.agents refuses an untrimmed snapshot and ready.session_agents drops it; ModSyncRequest takes it (the bridge trims)', () => {
    const w = worstCase()
    expect(CappedAgentsSnapshot.safeParse(w).success).toBe(false)
    const f = parseFrame({ ...env('session.agents'), agents: w })
    expect(f.ok).toBe(false)
    // inside `ready` it costs that field, never the whole frame (protocol audit O2)
    expect(ReadyFrame.shape.session_agents.parse(w)).toBeUndefined()
    expect(ModSyncRequest.safeParse({ mod_key: 'k'.repeat(43), agents: w }).success).toBe(true)
    const t = trimAgentsSnapshot(w)
    expect(parseFrame({ ...env('session.agents'), agents: t.snapshot }).ok).toBe(true)
  })

  it('the worst case fits after the trim with every row kept; ended rows lose recent before any live row does', () => {
    const w = worstCase()
    const before = structuredClone(w)
    const t = trimAgentsSnapshot(w)
    expect(t.trimmed).toBe(true)
    expect(t.bytes).toBeLessThanOrEqual(AGENT_LIMITS.frameBytes)
    expect(agentsSnapshotBytes(t.snapshot)).toBe(t.bytes)
    expect(w).toEqual(before) // input untouched
    expect(t.snapshot.rows).toHaveLength(AGENT_LIMITS.rows) // nothing dropped
    const ended = t.snapshot.rows.filter((r) => r.status === 'completed')
    const live = t.snapshot.rows.filter((r) => r.status === 'running')
    expect(ended.every((r) => r.recent.length === 0)).toBe(true)
    const emptied = live.map((r) => r.recent.length === 0)
    expect(emptied.some(Boolean)).toBe(true) // this case needs step 2 too
    expect(emptied.slice(emptied.indexOf(false)).some(Boolean)).toBe(false) // and takes the oldest live rows first
  })
})

describe('agentRowsFromEngine (lenient)', () => {
  it('tolerates missing fields: an id alone is a row', () => {
    const { rows, dropped } = agentRowsFromEngine([{ id: 'a1' }], { canStop: true })
    expect(dropped).toBe(0)
    expect(rows[0]).toEqual({
      id: 'a1',
      kind: 'subagent',
      type: 'agent',
      title: '',
      status: 'unknown',
      background: false,
      stoppable: false,
      recent: [],
    })
  })

  it('stoppable is computed, never taken: no capability or an ended row means false', () => {
    const raw = [
      { id: 'a', status: 'running', stoppable: true },
      { id: 'b', status: 'completed', stoppable: true },
      { id: 'c', status: 'weird', stoppable: true },
    ]
    expect(agentRowsFromEngine(raw, { canStop: false }).rows.map((r) => r.stoppable)).toEqual([false, false, false])
    expect(agentRowsFromEngine(raw, { canStop: true }).rows.map((r) => r.stoppable)).toEqual([true, false, false])
  })
})

describe('shared helpers', () => {
  it('markAgentsUnknown (mod lapsed): live rows unknown without Stop; ended rows unchanged', () => {
    const done = row({ id: 'd', status: 'completed', stoppable: false })
    const m = markAgentsUnknown(snap([row(), row({ id: 'w', status: 'waiting' }), done]), iso(NOW + 1))
    expect(m.rows.map((r) => r.status)).toEqual(['unknown', 'unknown', 'completed'])
    expect(m.rows.some((r) => r.stoppable)).toBe(false)
    expect(m.rows[2]).toBe(done)
    expect(m.at).toBe(iso(NOW + 1))
  })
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
  const mainState = (
    caps: SessionStateT['capabilities'] = ['compact'],
    over: Partial<SessionStateT> = {},
  ): SessionStateT => ({
    ...st(caps, 'hooks'),
    scope: 'main',
    ...over,
  })
  it('canStopAgent still refuses an ended or unstoppable row on SDK Main, but accepts an unknown one the host marks stoppable', () => {
    const s = snap([
      row({ id: 'off', stoppable: false }),
      row({ id: 'done', status: 'completed' }),
      row({ id: 'u', status: 'unknown', stoppable: false }),
      row({ id: 'quiet', status: 'unknown', stoppable: true }),
    ])
    for (const id of ['off', 'done', 'u', 'missing']) expect(canStopAgent(s, id, mainState())).toBe(false)
    expect(canStopAgent(s, 'quiet', mainState())).toBe(true)
    expect(canStopAgent(s, 'quiet', st(['stop']))).toBe(false) // a mod's unknown row is never stoppable
  })
  it('agentsForSession: a snapshot of another session than the state is not drawn', () => {
    const s = snap([row()])
    expect(agentsForSession(s, st(['stop']))).toBe(s)
    expect(agentsForSession(s, undefined)).toBe(s)
    expect(agentsForSession(s, st(['stop'], 'mod', 'sess_other'))).toBeUndefined()
    expect(agentsForSession(undefined, st(['stop']))).toBeUndefined()
  })
})

describe('the agent_stop control', () => {
  const ok = { ...env('session.control'), control_id: '01JBF3V7Q8K2M4N6P8R0S2T4C1', thread_id: 'general', ...owner }
  it('session.control: agent_stop needs agent_id; no other action takes one; it takes no args', () => {
    expect(parseFrame({ ...ok, action: 'agent_stop', agent_id: 'a1' }).ok).toBe(true)
    expect(parseFrame({ ...ok, action: 'agent_stop' }).ok).toBe(false)
    expect(parseFrame({ ...ok, action: 'agent_stop', agent_id: '' }).ok).toBe(false)
    expect(parseFrame({ ...ok, action: 'agent_stop', agent_id: 'x'.repeat(81) }).ok).toBe(false)
    expect(parseFrame({ ...ok, action: 'agent_stop', agent_id: 'a1', args: 'now' }).ok).toBe(false)
    expect(parseFrame({ ...ok, action: 'compact', agent_id: 'a1' }).ok).toBe(false)
    expect(parseFrame({ ...ok, action: 'stop', turn_id: 't1', agent_id: 'a1' }).ok).toBe(false)
    expect(parseFrame({ ...ok, action: 'agent_stop', agent_id: 'a1', turn_id: 't1' }).ok).toBe(false)
  })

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

describe('session.agents in the frame tables', () => {
  it('an app may not send one', () => {
    expect(parseFrame(fixtures['session.agents'], { direction: 'app_to_relay' }).ok).toBe(false)
  })
})

describe('old peers (review #1): what a new bridge publishes still parses with the parser main shipped', () => {
  // A frozen copy of the capability rule in main before this change (7c587be, session.ts): a strict enum of nine, and a
  // strict object, so one unknown capability refuses the whole state and the whole `ready`.
  const MAIN_CAPS = [
    'stop',
    'compact',
    'command',
    'clear',
    'model',
    'effort',
    'inventory',
    'permission_close',
    'sessions',
  ] as const
  const MainSessionState = SessionState.extend({ capabilities: z.array(z.enum(MAIN_CAPS)).max(9).default([]) })
  const MainReady = ReadyFrame.omit({ session_agents: true }).extend({ session_state: MainSessionState.optional() })
  const modState: SessionStateT = {
    session_id: 'sess_1',
    source: 'mod',
    capabilities: ['stop', 'compact', 'agents', 'agent_stop'],
    rate_limits: [],
    surfaces: [],
    at: AT,
  }

  it('wireSessionState (what the bridge publishes) parses under main, so an old cached app still goes online', () => {
    const wire = wireSessionState(modState)
    expect(wire.capabilities).toEqual(['stop', 'compact'])
    expect(MainSessionState.safeParse(wire).success).toBe(true)
    const ready = {
      ...env('ready'),
      session_id: 'sess_ready',
      policy: { max_frame_bytes: 262144, ping_ms: 25000 },
      server_seq: 0,
      presence: { bridge_online: true, last_seen: AT, queue_depth: 0 },
      session_state: wire,
      session_agents: fixtures['session.agents']?.agents, // a new relay adds it; main's `ready` is not strict
    }
    const old = MainReady.safeParse(ready)
    expect(old.success).toBe(true)
    expect(old.success && 'session_agents' in old.data).toBe(false) // stripped, not fatal
    expect(parseFrame(ready, { direction: 'relay_to_app' }).ok).toBe(true)
  })
  it('a new build reads unknown capabilities leniently: dropped, never fatal (the next capability is safe)', () => {
    const r = SessionState.safeParse({ ...modState, capabilities: ['stop', 'future_cap', 'stop', 'agents'] })
    expect(r.success && r.data.capabilities).toEqual(['stop', 'agents'])
  })
})
