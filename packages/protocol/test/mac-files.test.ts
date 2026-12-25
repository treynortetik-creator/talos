// gate-reads: packages/protocol/fixtures/wake-decision/* packages/protocol/fixtures/relay-redeploy/* packages/protocol/fixtures/spec-hash/vectors.json
// The files and hub lines the Mac app, the bridge and the hooks hand each other.

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, test } from 'vitest'
import {
  AGENT_REQUEST_SIGNED_MAX,
  AgentRequestFile,
  type AgentRowT,
  type AgentsSnapshotT,
  checkSdkMainAgentStop,
  checkSdkMainTurnControl,
  DesktopSessionHandoff,
  HUB_RPC_TOOLS,
  HubHubLine,
  HubWorkerLine,
  jcs,
  MainRestartCheckFile,
  newFleetJobId,
  newPeerMessageId,
  PEER_KIND_FLEET_STATUS,
  parsePeerMessage,
  readWorkersFile,
  SdkPermissionAnswer,
  SdkPermissionAsk,
  SPEC_HASH_PATTERN,
  specHash,
  type WakeDecisionInputT,
  WakeFile,
  WORKERS_UNREADABLE_KEY,
  WorkerEntry,
  WorkerLaunched,
  WorkersStatus,
  wakeDecision,
} from '../src/index.ts'
import { RelayConnectFile, RelayRedeployResult } from '../src/relay-redeploy.ts'
import { WAKE_COMMAND_MAX } from '../src/wake-file.ts'
import { oldParseWorkersFile } from './support/workers-file-before-last-active.ts'

describe('worker entry limit wait', () => {
  // workers.json carries, in a session's own entry, when Claude Code's own wait at a usage limit was first seen on its pane.
  const base = { state: 'live', tmux: 't-trip', cwd: '/home/alex/trip' }

  describe('workers.json limit_wait', () => {
    it('absent, null or junk is no wait, and never costs the entry', () => {
      for (const junk of [undefined, null, 'x', 5, {}, { since: 'yesterday' }, { reset: '2026-11-10T16:00:00.000Z' }]) {
        const e = WorkerEntry.parse({ ...base, limit_wait: junk })
        expect(e.limit_wait ?? undefined).toBeUndefined()
        expect(e.state).toBe('live')
      }
      const noReset = WorkerEntry.parse({ ...base, limit_wait: { since: '2026-11-10T12:00:00.000Z', reset: 'soon' } })
      expect(noReset.limit_wait).toEqual({ since: '2026-11-10T12:00:00.000Z' })
    })
  })
})

describe('worker last active', () => {
  // `last_active_at` in workers.json: the Mac saves a worker's last real activity so a relaunched app can carry the idle clock on.
  // Optional and tolerant on both sides: a bad value reads as none and never makes the file unreadable, and a bridge that has not
  // been updated still reads a file that has it.
  const file = (trip: Record<string, unknown>) =>
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: '2026-11-07T10:41:00.000Z', workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          tmux: 't-trip',
          cwd: '/home/alex/trip',
          last_turn_at: '2026-11-07T09:00:00.000Z',
          ...trip,
        },
        walk: { state: 'parked', tmux: 't-walk', cwd: '/home/alex/walk', parked_at: '2026-11-07T08:00:00.000Z' },
      },
    })

  describe('a bridge that has not been updated reads a file that has last_active_at', () => {
    const text = file({ last_active_at: '2026-11-07T10:40:12.250Z' })

    it('does not return null, and every other entry and field stays intact', () => {
      const f = oldParseWorkersFile(text)
      expect(f).not.toBeNull()
      expect(f?.supervisor.workers_supported).toBe(true)
      expect(f?.threads.trip).toMatchObject({ state: 'live', tmux: 't-trip', last_turn_at: '2026-11-07T09:00:00.000Z' })
      expect(f?.threads.walk).toMatchObject({ state: 'parked', parked_at: '2026-11-07T08:00:00.000Z' })
      expect(Object.keys(f?.threads ?? {}).sort()).toEqual(['trip', 'walk'])
    })
  })
})

describe('worker status fields', () => {
  // The late, optional fields of a workers.json entry (`needs_you`, `stopped_why`, `turn_started_at`) and Main's `needs_you` in
  const entry = (x: Record<string, unknown> = {}) => ({ state: 'parked', tmux: 't-trip', cwd: '/home/alex/trip', ...x })
  const file = (threads: Record<string, unknown>) =>
    JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: '2026-11-12T10:00:00.000Z' }, threads })

  describe('workers.json entry: the status fields', () => {
    it('a value that does not fit is none (or unknown) for that entry, never the file, and the other threads read', () => {
      const r = readWorkersFile(
        file({
          trip: entry({ needs_you: { kind: 7 }, stopped_why: 'solar_flare', turn_started_at: 'soon' }),
          garden: entry({ stopped_why: 'idle' }),
          nulls: entry({ needs_you: null, stopped_why: null, turn_started_at: null }),
        }),
      )
      expect(r?.unavailable).toEqual([])
      expect(r?.threads.trip?.needs_you).toBeUndefined()
      expect(r?.threads.trip?.stopped_why).toBe('unknown')
      expect(r?.threads.trip?.turn_started_at).toBeUndefined()
      expect(r?.threads.garden?.stopped_why).toBe('idle')
      expect(r?.threads.nulls?.needs_you ?? null).toBeNull()
      expect(r?.threads.nulls?.stopped_why ?? null).toBeNull()
    })
  })
})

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

    it(`a thread set aside under ${WORKERS_UNREADABLE_KEY} is unavailable; a K# copy holds nobody back`, () => {
      const f = readWorkersFile(
        text({
          threads: { trip: entry('trip'), walk: entry('walk') },
          [WORKERS_UNREADABLE_KEY]: { garden: '{"state":"x"}', 'walk#': '{"state":"y"}', walk: '{}' },
        }),
      )
      expect(f?.unavailable.slice().sort()).toEqual(['garden', 'walk'])
      expect(Object.keys(f?.threads ?? {}).sort()).toEqual(['trip', 'walk']) // read, but listed: unavailable wins
    })

    it('an error detail past 300 UTF-16 units is clipped, never the entry', () => {
      const detail = `${'x'.repeat(299)}😀 and more` // the emoji straddles unit 300
      const f = readWorkersFile(
        text({
          threads: {
            trip: entry('trip', {
              state: 'failed',
              error: { code: 'start_failed', detail, at: supervisor.heartbeat_at },
            }),
          },
        }),
      )
      expect(f?.unavailable).toEqual([])
      expect(f?.threads.trip?.error?.detail).toBe('x'.repeat(299))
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
    it('strips text from any other action: only a command carries it', () => {
      expect(WakeFile.parse({ ...base, action: 'park', text: '/compact' })).not.toHaveProperty('text')
      expect(
        WakeFile.parse({ ...base, message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'], text: '/compact' }),
      ).not.toHaveProperty('text')
    })
  })
})

describe('wake decision', () => {
  // The reader-side checks on a thread's wake file (wake-decision.ts). Same-uid code can write `workers/<id>/wake`, so the reader
  // (the Mac's WorkerWakes.takeWakes, the Linux supervisor's takeWake) is the place of record: freshness by `at`, the reader's own
  // gap and hourly cap on restart and fresh, fresh only when idle, and a notice for every control it carries out. The vectors in
  // fixtures/wake-decision/ are hand-written expectations; the Swift reader runs the same files.
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'wake-decision')
  type Vector = {
    name: string
    input: Omit<WakeDecisionInputT, 'wake'> & { wake: unknown }
    output: Record<string, unknown>
  }
  const vectors: Vector[] = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ name: f, ...JSON.parse(readFileSync(join(dir, f), 'utf8')) }))

  /** Every vector goes through the real wake-file parser first, exactly as a reader gets it off disk. */
  const run = (v: Vector) => wakeDecision({ ...v.input, wake: WakeFile.parse(v.input.wake) })

  describe('wake decision vectors (shared with the Swift reader)', () => {
    for (const v of vectors) it(v.name, () => expect(run(v)).toEqual(v.output))
  })
})

describe('main restart', () => {
  // The restart check the Mac app keeps fresh ($TALOS_APP_HOME/main-restart-check.json), read by the bridge's `restart_main`
  // tool. A newer app's reason must not make an older bridge's read fail: it degrades to `unknown`, one item, never the file.
  const good = {
    v: 1,
    at: '2026-11-12T10:00:00Z', // what Swift's ISO8601DateFormatter writes: no fraction
    will_return: false,
    reasons: ['launch_changed', 'too_soon'],
  }

  describe('main-restart-check.json', () => {
    it('an unknown reason reads as unknown and the rest of the file still reads', () => {
      const r = MainRestartCheckFile.parse({ ...good, reasons: ['launch_changed', 'moon_phase', 7, 'too_soon'] })
      expect(r.reasons).toEqual(['launch_changed', 'unknown', 'unknown', 'too_soon'])
      expect(r.will_return).toBe(false)
    })

    it('missing or wrong-typed core fields are unreadable (the reader then answers no)', () => {
      for (const bad of [
        { ...good, v: 2 },
        { ...good, will_return: 'yes' },
        { ...good, at: 'yesterday' },
        { ...good, reasons: 'too_soon' },
        { ...good, reasons: Array(40).fill('too_soon') },
        { v: 1, at: good.at, reasons: [] },
      ])
        expect(MainRestartCheckFile.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    })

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

describe('mac app features', () => {
  // The Mac app's own features on their way to a page that is not in its window: workers.json `supervisor.app_features` (written by the Mac
  // app), then `workers.status` and `ready.workers_status`. A list that cannot be read never costs the file or the frame.
  const AT = '2026-11-12T10:00:00.000Z'
  const fileWith = (supervisor: Record<string, unknown>) =>
    readWorkersFile(JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: AT, ...supervisor }, threads: {} }))
  const statusWith = (over: Record<string, unknown>) =>
    WorkersStatus.parse({
      supported: true,
      supervisor_online: true,
      threads: [],
      governor: { state: 'ok' },
      at: AT,
      ...over,
    })

  describe('app_features', () => {
    it('a value that is not a list is none, never an unreadable file or a dropped frame', () => {
      for (const app_features of ['slack-bot-token', 7, null, { a: 1 }]) {
        const f = fileWith({ app_features })
        expect(f).not.toBeNull()
        expect(f?.supervisor.app_features).toBeUndefined()
        expect(statusWith({ app_features }).app_features).toBeUndefined()
      }
    })
  })
})

describe('fleet status', () => {
  // The job-status frame between fleet machines (peer.ts): a request with a job id, a report with a job state, and nothing that
  // changes what an older frame means.
  const base = () => ({
    v: 1,
    id: newPeerMessageId(),
    from: 'linked',
    text: 'job status?',
    chain: 0,
    from_peer_task: false,
    sent_at: new Date().toISOString(),
  })

  describe('the job-status frame', () => {
    const K = PEER_KIND_FLEET_STATUS
    test('a state a newer machine adds degrades that entry only: the frame still parses and keeps the value', () => {
      const job_states = [
        { job: newFleetJobId(), state: 'held' },
        { job: newFleetJobId(), state: 'paused_for_review' },
      ]
      const p = parsePeerMessage({ ...base(), kind: K, job_states })
      expect(p.success && p.data.job_states?.map((e) => e.state)).toEqual(['held', 'paused_for_review'])
    })
  })
})

describe('desktop session handoff', () => {
  // The session hand-off file the bridge leaves for the Mac app: the shared fixtures parse, and a bad one does not.
  const fx = (n: string) =>
    JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'fixtures', 'desktop-session-handoff', `${n}.json`), 'utf8'),
    )

  describe('DesktopSessionHandoff', () => {
    it('accepts the shared fixtures', () => {
      expect(DesktopSessionHandoff.safeParse(fx('valid')).success).toBe(true)
      expect(DesktopSessionHandoff.safeParse(fx('valid-seen')).success).toBe(true)
    })
  })
})

describe('relay redeploy', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'relay-redeploy')
  const fx = (n: string) => JSON.parse(readFileSync(join(dir, `${n}.json`), 'utf8')) as Record<string, unknown>

  describe('relay-connect.json', () => {
    it('a token connection says which kind of token; a file with no via is refused', () => {
      const { kind: _k, ...noKind } = fx('connect-token')
      expect(RelayConnectFile.safeParse(noKind).success).toBe(false)
      const { via: _v, ...noVia } = fx('connect-token')
      expect(RelayConnectFile.safeParse(noVia).success).toBe(false)
    })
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
    it('no fixture holds a token field', () => {
      for (const f of readdirSync(dir))
        for (const key of Object.keys(JSON.parse(readFileSync(join(dir, f), 'utf8')) as object))
          expect(key).not.toMatch(/token|secret|bearer|password|key/i)
    })
  })

  describe('the redeploy request and result', () => {
    it('an unknown error code parses as other, and a long error text is cut', () => {
      expect(RelayRedeployResult.parse({ ...fx('result-error'), code: 'brand_new' }).code).toBe('other')
      expect(RelayRedeployResult.parse({ ...fx('result-error'), code: 7 }).code).toBe('other')
      expect(
        RelayRedeployResult.parse({ ...fx('result-error'), error: 'x'.repeat(900) }).error?.length,
      ).toBeLessThanOrEqual(200)
    })
  })
})

describe('hub perm', () => {
  // The hub socket's permission request from the kit's PermissionRequest hook (docs/CLAUDE-CODE.md C3.9): what an older and a
  // newer hook may send, and that an unknown answer from a newer hub is one value the hook ignores, not a line it cannot read.
  const base = { t: 'perm', id: 'h_1', tool_name: 'Bash', tool_input: { command: 'rm -rf /home/alex/x' } }

  describe('hub perm lines', () => {
    it('fields a newer hook adds are ignored, not refused', () => {
      const r = HubWorkerLine.safeParse({ ...base, permission_mode: 'bypassPermissions', future: { a: 1 } })
      expect(r.success).toBe(true)
    })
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
    it('the answer: allow, deny, none, and a value from a newer hub all parse (the hook acts on allow and deny only)', () => {
      for (const decision of ['allow', 'deny', 'none', 'allow_always'])
        expect(
          HubHubLine.safeParse({ t: 'perm_result', id: 'h_1', decision, reason: 'owner', extra: 1 }).success,
          decision,
        ).toBe(true)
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
    it('a request for each known tool, and for a tool from a newer worker, parses', () => {
      for (const tool of [...HUB_RPC_TOOLS, 'schedule_something_newer'])
        expect(HubWorkerLine.safeParse({ t: 'rpc', id: 'rpc_1', tool, args: { a: 1 } }).success, tool).toBe(true)
    })
    it('a request carries no thread: a worker cannot name one', () => {
      expect(
        HubWorkerLine.safeParse({ t: 'rpc', id: 'x', tool: 'schedules_list', args: {}, thread_id: 'garden' }).success,
      ).toBe(false)
    })
  })
})

describe('sdk host', () => {
  // The shared SDK contracts (src/sdk-host.ts): what a valid shape is, and that a wrong one is refused.
  const ask = { requestId: 'req_1', thread: 'main', tool: 'Bash', input: { command: 'ls' }, kind: 'approval' }
  const q = { id: 'q1', header: 'Pick', question: 'Which one?', options: [{ label: 'A', description: 'first' }] }

  describe('SdkPermissionAsk', () => {
    it('is keyed by requestId: toolUseId is optional, requestId is not', () => {
      expect(SdkPermissionAsk.safeParse(ask).success).toBe(true)
      expect(SdkPermissionAsk.safeParse({ ...ask, toolUseId: 'toolu_1' }).success).toBe(true)
      const { requestId: _r, ...noKey } = ask
      expect(SdkPermissionAsk.safeParse({ ...noKey, toolUseId: 'toolu_1' }).success).toBe(false)
      expect(SdkPermissionAsk.safeParse({ ...ask, requestId: '' }).success).toBe(false)
    })
    it('refuses a kind it does not know, a bad thread id and an over-long question list', () => {
      expect(SdkPermissionAsk.safeParse({ ...ask, kind: 'telepathy' }).success).toBe(false)
      expect(SdkPermissionAsk.safeParse({ ...ask, thread: 'All' }).success).toBe(false)
      expect(SdkPermissionAsk.safeParse({ ...ask, thread: 'all' }).success).toBe(false)
      expect(
        SdkPermissionAsk.safeParse({ ...ask, questions: Array.from({ length: 50 }, () => ({ ...q, options: [] })) })
          .success,
      ).toBe(false)
      expect(SdkPermissionAsk.safeParse({ ...ask, defaultToNo: 'yes' }).success).toBe(false)
    })
  })

  describe('SdkPermissionAnswer', () => {
    it('refuses a decision it does not know (acceptAlways is not offered) and non-text feedback', () => {
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'acceptAlways' }).success).toBe(false)
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'yes' }).success).toBe(false)
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r' }).success).toBe(false)
      expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'accept', feedback: 5 }).success).toBe(false)
    })
  })
})

describe('spec hash', () => {
  // specHash (spec-hash.ts) against the shared vectors (fixtures/spec-hash/vectors.json), which the Mac's twin reads too; and the
  // two WorkerLaunched fields that keep it.
  const DOC = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/spec-hash/vectors.json'), 'utf8')) as {
    vectors: Array<{
      name: string
      input: Record<string, unknown>
      jcs: string
      hash: string
      undefined_paths?: Array<Array<string | number>>
    }>
    must_throw: Array<{
      name: string
      input: Record<string, unknown>
      replace?: { path: string[]; with: 'NaN' | 'Infinity' }
    }>
  }

  /** A deep copy of `o` with `value` put at `path` (keys and array indexes). */
  function put(o: Record<string, unknown>, path: Array<string | number>, value: unknown): Record<string, unknown> {
    const copy = structuredClone(o)
    let at: Record<string | number, unknown> = copy
    for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, unknown>
    at[path[path.length - 1] as string | number] = value
    return copy
  }

  describe('specHash: the shared vectors', () => {
    for (const v of DOC.vectors)
      it(v.name, () => {
        let input: Record<string, unknown> = v.input
        for (const p of v.undefined_paths ?? []) input = put(input, p, undefined)
        expect(jcs(v.input)).toBe(v.jcs)
        expect(specHash(input)).toBe(v.hash)
        expect(v.hash).toMatch(SPEC_HASH_PATTERN)
      })
  })

  describe('WorkerLaunched: spec_hash and update_tried_hash', () => {
    const base = { cwd: '/home/alex/work', mcp_allow: [] }
    const h = `sha256:${'a'.repeat(64)}`
    it('are optional; a value that is not a hash reads as missing, never a parse failure', () => {
      expect(WorkerLaunched.parse(base).spec_hash).toBeUndefined()
      const both = WorkerLaunched.parse({ ...base, spec_hash: h, update_tried_hash: h })
      expect(both).toMatchObject({ spec_hash: h, update_tried_hash: h })
      for (const bad of ['sha256:ABC', `sha256:${'a'.repeat(63)}`, `md5:${'a'.repeat(64)}`, 7, null]) {
        const r = WorkerLaunched.safeParse({ ...base, spec_hash: bad, update_tried_hash: bad })
        expect(r.success, String(bad)).toBe(true)
        expect(r.data?.spec_hash, String(bad)).toBeUndefined()
      }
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
        expect(checkSdkMainAgentStop(stop({ agent_id }), NOW, 'sess_1', held)).toMatchObject({
          code: 'agent_not_found',
        })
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
      expect(checkSdkMainTurnControl({ ...stopTurn('sess_1'), args: 'x' }, NOW, false, 'e1', idle(true))).toMatchObject(
        {
          code: 'args_invalid',
        },
      )
    })
  })
})
