// gate-reads: packages/protocol/fixtures/wake-decision/* packages/protocol/fixtures/relay-redeploy/* packages/protocol/fixtures/spec-hash/vectors.json
// The files and hub lines the Mac app, the bridge and the hooks hand each other.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AGENT_REQUEST_SIGNED_MAX,
  AgentRequestFile,
  type AgentRowT,
  type AgentsSnapshotT,
  checkSdkMainAgentStop,
  checkSdkMainTurnControl,
  HubHubLine,
  HubWorkerLine,
  readWorkersFile,
  SdkPermissionAnswer,
  specHash,
  WakeFile,
  WORKERS_UNREADABLE_KEY,
  wakeDecision,
} from '../src/index.ts'
import { RelayConnectFile } from '../src/relay-redeploy.ts'
import { WAKE_COMMAND_MAX } from '../src/wake-file.ts'

describe('workers read', () => {
  // Audit O3, the hub's side of workers-unreadable.ts: one workers.json entry the bridge cannot read costs that thread only. It
  // is unavailable (never "off", never started on a guess); every other thread reads as written. The whole file is refused
  // only in the WORKERS_FILE_REFUSED_WHEN cases. parseWorkersFile stays all-or-nothing for a writer (the Linux supervisor),
  // which must never save fewer entries than it read.
  const supervisor = { pid: 1, heartbeat_at: '2026-11-11T10:00:00.000Z', workers_supported: true }
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    state: 'live',
    tmux: `t-${id}`,
    cwd: `/home/alex/${id}`,
    ...extra,
  })
  const text = (o: Record<string, unknown>) => JSON.stringify({ v: 1, supervisor, ...o })

  describe('readWorkersFile: entry by entry', () => {
    it('an entry it cannot read is unavailable; the others read as written', () => {
      for (const bad of [
        entry('garden', { cwd: 'relative/path' }), // outside the grammar (a hand-edited config seeds it)
        entry('garden', { model: 'not a model!' }),
        entry('garden', { state: 'daydreaming' }), // may be running: never treated as resting
        7,
        ['an', 'array'],
      ]) {
        const f = readWorkersFile(text({ threads: { trip: entry('trip'), garden: bad } }))
        expect(f, JSON.stringify(bad)).not.toBeNull()
        expect(Object.keys(f?.threads ?? {})).toEqual(['trip'])
        expect(f?.threads.trip?.state).toBe('live')
        expect(f?.unavailable).toEqual(['garden'])
      }
    })

    it('refuses the whole file only where the contract says', () => {
      for (const bad of [
        'not json',
        '[]',
        '"a string"',
        JSON.stringify({ v: 2, supervisor, threads: {} }),
        text({}), // threads missing
        text({ threads: [] }),
        text({ threads: 'x' }),
        text({ threads: {}, [WORKERS_UNREADABLE_KEY]: ['x'] }),
        text({ threads: {}, [WORKERS_UNREADABLE_KEY]: 'x' }),
      ])
        expect(readWorkersFile(bad), bad).toBeNull()
      expect(readWorkersFile(text({ threads: {} }))?.unavailable).toEqual([])
    })
  })
})

describe('wake command', () => {
  // The `command` wake (wake-file.ts): one bounded line of slash command text for an SDK thread's session; nothing else carries text.
  const base = { v: 1, thread_id: 'work', message_ids: [], at: '2026-12-04T12:00:00.000Z', reason: 'control' }

  describe('WakeFile command', () => {
    it('refuses an oversized, empty, multi-line or missing text', () => {
      for (const text of [`/${'x'.repeat(WAKE_COMMAND_MAX)}`, '', '/a\n/b', '/a\u0000b', '/a b', undefined])
        expect(
          WakeFile.safeParse({ ...base, action: 'command', ...(text === undefined ? {} : { text }) }).success,
        ).toBe(false)
    })
  })
})

describe('main restart', () => {
  describe('main-restart-check.json', () => {
    it('the proof: exactly device_id, osig and signed_b64url, each in its shape, signed text capped', () => {
      const base = { v: 1, control_id: '01JD0000000000000000000000', action: 'restart', ts: 1 }
      const proof = { device_id: 'd_rjxnk4xufxem5xago5zd', osig: 'A'.repeat(86), signed_b64url: 'eyJ2IjoxfQ' }
      expect(AgentRequestFile.parse({ ...base, proof }).proof).toEqual(proof)
      for (const bad of [
        { ...proof, extra: 1 },
        { device_id: proof.device_id, osig: proof.osig },
        { ...proof, osig: 'A'.repeat(85) },
        { ...proof, device_id: 'phone' },
        { ...proof, signed_b64url: 'eyJ2Ijox+Q==' },
        { ...proof, signed_b64url: 'A'.repeat(AGENT_REQUEST_SIGNED_MAX + 1) },
        'signed',
        null,
      ])
        expect(AgentRequestFile.safeParse({ ...base, proof: bad }).success, JSON.stringify(bad)).toBe(false)
    })
  })
})

describe('relay redeploy', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'relay-redeploy')
  const fx = (n: string) => JSON.parse(readFileSync(join(dir, `${n}.json`), 'utf8')) as Record<string, unknown>

  describe('relay-connect.json', () => {
    it('the domain is a bare hostname: no scheme, port, path or space', () => {
      for (const bad of [
        'https://relay.example.com',
        'relay.example.com:443',
        'relay.example.com/x',
        'a b',
        '',
        '-x.com',
      ])
        expect(RelayConnectFile.safeParse({ ...fx('connect-app'), domain: bad }).success, bad).toBe(false)
    })
  })
})

describe('hub perm', () => {
  // The hub socket's permission request from the kit's PermissionRequest hook (docs/CLAUDE-CODE.md C3.9): what an older and a
  // newer hook may send, and that an unknown answer from a newer hub is one value the hook ignores, not a line it cannot read.
  const base = { t: 'perm', id: 'h_1', tool_name: 'Bash', tool_input: { command: 'rm -rf /home/alex/x' } }

  describe('hub perm lines', () => {
    it('a bad thread id, a short nonce, a bad pid, no id and no tool are refused', () => {
      for (const bad of [
        { ...base, thread_id: 'Not A Thread' },
        { ...base, thread_id: 'trip', nonce: 'short' },
        { ...base, thread_id: 'trip', pid: -1 },
        { ...base, thread_id: 'trip', pid: 1.5 },
        { t: 'perm', tool_name: 'Bash' },
        { t: 'perm', id: 'h_1' },
        { t: 'perm', id: 'h_1', tool_name: '' },
        { t: 'perm', id: '', tool_name: 'Bash' },
      ])
        expect(HubWorkerLine.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    })
    it('an answered question may carry the tapped option by index; one that is not an index is refused, never dropped (#2130)', () => {
      const line = { t: 'perm_result', id: 'h_1', decision: 'answer', answers: { 0: 'x'.repeat(2000) } }
      expect(HubHubLine.parse(line)).toMatchObject({ answers: line.answers })
      expect(HubHubLine.parse({ ...line, choices: { 0: 1 } })).toMatchObject({
        answers: line.answers,
        choices: { 0: 1 },
      })
      for (const choice of [-1, 1.5, '1', true, null])
        expect(HubHubLine.safeParse({ ...line, choices: { 0: choice } }).success, String(choice)).toBe(false)
    })
  })
})

describe('hub rpc', () => {
  // The hub socket's schedule request (docs/OPTION-C.md "Thread schedules"): one unknown tool is one refused answer, not a
  // line the hub cannot read.
  describe('hub rpc lines', () => {
    it('a request carries no thread: a worker cannot name one', () => {
      expect(
        HubWorkerLine.safeParse({ t: 'rpc', id: 'x', tool: 'schedules_list', args: {}, thread_id: 'garden' }).success,
      ).toBe(false)
    })
  })
})

describe('sdk host', () => {
  describe('SdkPermissionAnswer', () => {
    it('refuses a decision it does not know (acceptAlways is not offered) and non-text feedback', () => {
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'acceptAlways' }).success).toBe(false)
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'yes' }).success).toBe(false)
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r' }).success).toBe(false)
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'accept', feedback: 5 }).success).toBe(false)
    })
  })
})

describe('session sdk main', () => {
  // The checks of a control that goes to SDK Main (no mod): agent_stop is judged against the held snapshot, and the host's
  // shape check lets it through only with one agent id and nothing else.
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
      expect(checkSdkMainTurnControl({ ...stopTurn('sess_1'), args: 'x' }, NOW, false, 'e1', idle(true))).toMatchObject(
        {
          code: 'args_invalid',
        },
      )
    })
  })
})

it('Mac and bridge agree on which launch settings need a restart', () => {
  const { vectors } = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/spec-hash/vectors.json'), 'utf8'))
  for (const v of vectors) if (!v.undefined_paths) expect(specHash(v.input), v.name).toBe(v.hash)
})

it.each([
  'restart-taken-busy-waits-for-turn',
  'fresh-refused-while-busy',
  'age-5-minutes-and-1ms-stale',
  'clock-set-back-entry-ahead-still-counts',
])('wake decision: %s', (name) => {
  const { input, output } = JSON.parse(
    readFileSync(join(import.meta.dirname, '../fixtures/wake-decision', `${name}.json`), 'utf8'),
  )
  const decision = wakeDecision({ ...input, wake: WakeFile.parse(input.wake) })
  expect(decision.take).toBe(output.take)
  if (decision.take) expect(decision.counted).toBe(output.counted)
  else expect(decision.why).toBe(output.why)
})
