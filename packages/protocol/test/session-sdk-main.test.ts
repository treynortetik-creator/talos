// The checks of a control that goes to SDK Main (no mod): agent_stop is judged against the held snapshot, and the host's
// shape check lets it through only with one agent id and nothing else.
import { describe, expect, it } from 'vitest'
import { type AgentRowT, type AgentsSnapshotT, checkSdkMainAgentStop, checkSdkMainTurnControl } from '../src/index.ts'

const AT = '2030-03-04T12:00:00.000Z'
const NOW = Date.parse(AT)
const row = (over: Partial<AgentRowT> = {}): AgentRowT => ({
  id: 'bg1',
  kind: 'shell',
  type: 'shell',
  title: 'sleep 600',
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
const stop = (over: Record<string, unknown> = {}) => ({ action: 'agent_stop', ts: AT, agent_id: 'bg1', ...over })

describe('checkSdkMainAgentStop', () => {
  it('passes a live stoppable row of the session Main is in', () => {
    expect(checkSdkMainAgentStop(stop(), NOW, 'sess_1', snap([row()]))).toEqual({ ok: true })
    // the host marked it unknown after a quiet spell but its child runs: Stop must still reach it
    const quiet = snap([row({ status: 'unknown' })])
    expect(checkSdkMainAgentStop(stop(), NOW, 'sess_1', quiet)).toEqual({ ok: true })
    expect(
      checkSdkMainAgentStop(stop(), NOW, 'sess_1', snap([row({ status: 'unknown', stoppable: false })])),
    ).toMatchObject({
      code: 'agent_not_found',
    })
  })
  it('answers agent_not_found for an id that is not held, ended, unstoppable, of another session, or can_stop false', () => {
    const held = snap([row(), row({ id: 'done', status: 'completed' }), row({ id: 'off', stoppable: false })])
    for (const agent_id of ['missing', 'done', 'off'])
      expect(checkSdkMainAgentStop(stop({ agent_id }), NOW, 'sess_1', held)).toMatchObject({ code: 'agent_not_found' })
    expect(checkSdkMainAgentStop(stop(), NOW, 'sess_2', held)).toMatchObject({ code: 'agent_not_found' })
    expect(checkSdkMainAgentStop(stop(), NOW, 'sess_1', { ...held, can_stop: false })).toMatchObject({
      code: 'agent_not_found',
    })
    expect(checkSdkMainAgentStop(stop(), NOW, 'sess_1', undefined)).toMatchObject({ code: 'agent_not_found' })
  })
  it('refuses a stale tap, arguments, a turn id, a missing id and another action', () => {
    const held = snap([row()])
    expect(checkSdkMainAgentStop(stop(), NOW + 3 * 60_000, 'sess_1', held)).toMatchObject({ code: 'control_stale' })
    expect(checkSdkMainAgentStop(stop({ args: 'x' }), NOW, 'sess_1', held)).toMatchObject({ code: 'args_invalid' })
    expect(checkSdkMainAgentStop(stop({ turn_id: 't' }), NOW, 'sess_1', held)).toMatchObject({ code: 'args_invalid' })
    expect(checkSdkMainAgentStop(stop({ agent_id: undefined }), NOW, 'sess_1', held)).toMatchObject({
      code: 'args_invalid',
    })
    expect(checkSdkMainAgentStop({ action: 'stop', ts: AT }, NOW, 'sess_1', held)).toMatchObject({
      code: 'capability_missing',
    })
  })
})

describe('checkSdkMainTurnControl: an idle Stop with live background tasks', () => {
  const stopTurn = (turn_id: string) => ({ action: 'stop', ts: AT, turn_id })
  const idle = (tasks: boolean, sessionId: string | undefined = 'sess_1') => ({ sessionId, tasks })
  it('passes only for an idle Main whose host says tasks are live, naming the session id', () => {
    expect(checkSdkMainTurnControl(stopTurn('sess_1'), NOW, false, 'e1', idle(true))).toEqual({ ok: true })
    expect(checkSdkMainTurnControl(stopTurn('sess_1'), NOW, false, 'e1', idle(false))).toMatchObject({
      code: 'turn_mismatch',
    })
    expect(checkSdkMainTurnControl(stopTurn('sess_1'), NOW, false, 'e1')).toMatchObject({ code: 'turn_mismatch' }) // as before
    expect(checkSdkMainTurnControl(stopTurn('sess_x'), NOW, false, 'e1', idle(true))).toMatchObject({
      code: 'turn_mismatch',
    })
    expect(checkSdkMainTurnControl(stopTurn('e1'), NOW, false, 'e1', idle(true))).toMatchObject({
      code: 'turn_mismatch',
    }) // the epoch is not the handle
    expect(
      checkSdkMainTurnControl(stopTurn('sess_1'), NOW, false, 'e1', { sessionId: undefined, tasks: true }),
    ).toMatchObject({
      code: 'turn_mismatch',
    })
    expect(checkSdkMainTurnControl({ ...stopTurn('sess_1'), args: 'x' }, NOW, false, 'e1', idle(true))).toMatchObject({
      code: 'args_invalid',
    })
  })
  it('a busy Main still takes only its turn id: the session id and tasks change nothing', () => {
    expect(checkSdkMainTurnControl(stopTurn('e1'), NOW, true, 'e1', idle(true))).toEqual({ ok: true })
    expect(checkSdkMainTurnControl(stopTurn('sess_1'), NOW, true, 'e1', idle(true))).toMatchObject({
      code: 'turn_mismatch',
    })
  })
})

describe('checkSdkMainTurnControl with agent_stop', () => {
  it('passes the shape whether or not a turn runs, and still refuses what it refused before', () => {
    expect(checkSdkMainTurnControl(stop(), NOW, false, undefined)).toEqual({ ok: true })
    expect(checkSdkMainTurnControl(stop(), NOW, true, 'e1')).toEqual({ ok: true })
    expect(checkSdkMainTurnControl({ action: 'command', ts: AT }, NOW, false, undefined)).toMatchObject({
      code: 'capability_missing',
    })
    expect(checkSdkMainTurnControl({ action: 'stop', ts: AT, turn_id: 'old' }, NOW, true, 'e1')).toMatchObject({
      code: 'turn_mismatch',
    })
  })
})
