// gate-reads: packages/protocol/fixtures/option-c/*
// Option C protocol (docs/OPTION-C.md 9.1, WP-OC0): the per-thread switch is opt-in and off by default, old configs and
// frames are unchanged, and the shared files (workers.json, the wake file, hub lines) parse the same on every side.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AgentConfig,
  canBeDedicated,
  checkWorkerCwd,
  clearArchivedSessions,
  DedicatedConfig,
  DedicatedConfigStrict,
  dedicatedPatchIssue,
  FRAME_TYPES,
  isFrameFor,
  jcs,
  NEVER_DEDICATED_THREADS,
  OWNER_FRAME_TYPES,
  parseFrame,
  parseWorkersFile,
  SessionKind,
  SessionState,
  sessionFieldsIssue,
  strongestPointerHold,
  Thread,
  threadSessionMode,
  WakeFile,
  WorkerStatusFailure,
  WorkerStatusItem,
  WorkersStatus,
} from '../src/index.ts'
import { loadExample, loadFixtures } from './helpers.ts'

const OC = join(import.meta.dirname, '..', 'fixtures', 'option-c')
const fx = (name: string) => readFileSync(join(OC, name), 'utf8')
const frames = loadFixtures()

const base = {
  id: 'trip',
  name: 'Trip planning',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
} as const

function configWith(threads: unknown[], dedicated?: unknown) {
  const cfg = AgentConfig.parse(loadExample('default'))
  return AgentConfig.parse({ ...cfg, threads: [...cfg.threads, ...threads], ...(dedicated ? { dedicated } : {}) })
}

describe('old configs are unchanged', () => {
  it('a thread without the new fields round-trips byte-equal', () => {
    const parsed = Thread.parse(JSON.parse(JSON.stringify(base)))
    expect(jcs(parsed)).toBe(jcs(base))
  })
})

describe('the switch', () => {
  it('reads junk as shared or off, but refuses to write it', () => {
    for (const session_opts of [
      { cwd: 'relative/path' },
      { cwd: '/ok\npath' },
      { cwd: `/${'a'.repeat(600)}` },
      { model: '--channels' },
      { model: 'opus; rm -rf' },
      { effort: 'HIGH' },
      { idle_park_min: 4 },
      { idle_park_min: 721 },
    ]) {
      const label = JSON.stringify(session_opts)
      expect(sessionFieldsIssue({ threads: [{ ...base, session_opts }] }), label).toMatch(/not valid/)
    }
    expect(Thread.parse({ ...base, session: 'own' }).session).toBeUndefined()
    expect(sessionFieldsIssue({ threads: [{ ...base, session: 'own' }] })).toMatch(/session mode/)
    expect(DedicatedConfigStrict.safeParse({ max_live: 7 }).success).toBe(false)
    expect(sessionFieldsIssue({ dedicated: { max_live: 7 } })).toMatch(/not valid/)
    expect(sessionFieldsIssue({ threads: [base], dedicated: { enabled: true } })).toBeNull()
  })

  it('one field this build cannot read falls back alone: the switch, the folder and the rest survive', () => {
    const d = DedicatedConfig.parse({ enabled: true, max_live: 8, governor: { five_hour: 0, weekly: 90 } })
    expect(d).toEqual({
      enabled: true,
      max_live: 3,
      governor: { five_hour: 80, weekly: 90, park_all: 95, off: false },
      restart_on_update: true,
    })
    expect(DedicatedConfig.parse({ enabled: true, governor: 'x' }).governor.five_hour).toBe(80)
    const t = Thread.parse({
      ...base,
      session: 'dedicated',
      session_opts: { cwd: '/Users/example/p', idle_park_min: 9999 },
    })
    expect(t.session_opts).toEqual({ cwd: '/Users/example/p', model: 'inherit', idle_park_min: 30 })
  })

  it('dedicated only when on, asked for, and allowed', () => {
    const c = configWith(
      [
        { ...base, session: 'dedicated' },
        { ...base, id: 'garden', session: 'shared' },
        { ...base, id: 'old', session: 'dedicated', archived: true },
      ],
      { enabled: true },
    )
    expect(threadSessionMode(c, 'trip')).toBe('dedicated')
    expect(threadSessionMode(c, 'garden')).toBe('shared')
    expect(threadSessionMode(c, 'old')).toBe('shared')
    expect(threadSessionMode(c, 'nope')).toBe('shared')
  })

  it('main front doors can never be dedicated: default thread, general, inbox, system threads', () => {
    const cfg = AgentConfig.parse(loadExample('five-threads'))
    const all = AgentConfig.parse({
      ...cfg,
      dedicated: { enabled: true },
      threads: cfg.threads.map((t) => ({ ...t, session: 'dedicated' })),
    })
    for (const id of [...NEVER_DEDICATED_THREADS, all.default_thread]) {
      if (!all.threads.some((t) => t.id === id)) continue
      expect(canBeDedicated(all, id), id).toBe(false)
      expect(threadSessionMode(all, id), id).toBe('shared')
    }
    for (const t of all.threads.filter((x) => x.kind === 'system')) expect(canBeDedicated(all, t.id)).toBe(false)
    expect(dedicatedPatchIssue(cfg, all)).toMatch(/can't have its own session/)
    // a config that already breaks the rule doesn't block an unrelated change, and switching off is never refused
    expect(dedicatedPatchIssue(all, { ...all, dedicated: { enabled: false } })).toBeNull()
    expect(dedicatedPatchIssue(all, all)).toBeNull()
  })

  it('archiving a dedicated thread turns it back to shared instead of being refused', () => {
    const cfg = AgentConfig.parse({ ...loadExample('default'), dedicated: { enabled: true } })
    const on = AgentConfig.parse({ ...cfg, threads: [...cfg.threads, { ...base, session: 'dedicated' }] })
    const archived = { ...on, threads: on.threads.map((t) => (t.id === 'trip' ? { ...t, archived: true } : t)) }
    const cleared = clearArchivedSessions(archived)
    expect(cleared.threads.find((t) => t.id === 'trip')).not.toHaveProperty('session')
    expect(dedicatedPatchIssue(on, cleared)).toBeNull()
    expect(clearArchivedSessions(on)).toBe(on) // nothing to clear: the same object
  })
})

describe('checkWorkerCwd (lexical half; the bridge adds realpath and exists)', () => {
  it('claudeDir: where ~/.claude really is, when it is a symlink', () => {
    const r = {
      home: '/Users/example',
      talosHome: '/Users/example/.config/talos/app',
      claudeDir: '/Users/example/dot/claude',
    }
    expect(checkWorkerCwd('/Users/example/dot/claude/projects', r)).not.toBeNull()
    expect(checkWorkerCwd('/Users/example/dot/claude', r)).not.toBeNull()
    expect(checkWorkerCwd('/Users/example/dot/claude-work', r)).toBeNull()
    expect(checkWorkerCwd('/Users/example/dot/claude', { ...r, claudeDir: null })).toBeNull()
  })

  const roots = { home: '/Users/example', talosHome: '/Users/example/.talos-app' }
  it('accepts folders under home', () => {
    expect(checkWorkerCwd('/Users/example/Projects/trip', roots)).toBeNull()
    expect(checkWorkerCwd('/Users/example/talos-agent/', roots)).toBeNull()
  })
  it.each([
    ['relative', 'Projects/trip'],
    ['home itself', '/Users/example'],
    ['outside home', '/tmp/x'],
    ['dot-dot escape', '/Users/example/../other'],
    ['dot segment', '/Users/example/./p'],
    ['~/.claude', '/Users/example/.claude'],
    ['inside ~/.claude', '/Users/example/.claude/projects/x'],
    ['the talos home', '/Users/example/.talos-app'],
    ['inside the talos home', '/Users/example/.talos-app/threads'],
    ['control character', '/Users/example/a\u0007b'],
  ])('refuses %s', (_label, cwd) => {
    expect(checkWorkerCwd(cwd, roots)).not.toBeNull()
  })
  it('refuses a sibling folder that only shares the prefix', () => {
    const r = { home: '/Users/example/me', talosHome: '/Users/example/me/.talos-app' }
    expect(checkWorkerCwd('/Users/example/meme/p', r)).not.toBeNull()
    expect(checkWorkerCwd('/Users/example/me/p', r)).toBeNull()
  })
})

describe('workers.json, the wake file, hub lines', () => {
  it('a thread session the Mac refused for being wider than main keeps its file readable, with the axis', () => {
    const f = JSON.parse(fx('workers.json'))
    f.threads.trip.state = 'failed'
    f.threads.trip.error = {
      code: 'mode_escalation_denied',
      axis: 'mcp',
      detail: 'the main session cannot use these MCP servers: local-db',
      at: '2026-11-01T00:00:00.000Z',
    }
    const parsed = parseWorkersFile(JSON.stringify(f))
    expect(parsed?.threads.trip?.error?.code).toBe('mode_escalation_denied')
    expect(parsed?.threads.trip?.error?.axis).toBe('mcp')
    // an axis this build does not know is dropped, never the file
    f.threads.trip.error.axis = 'something_new'
    expect(parseWorkersFile(JSON.stringify(f))?.threads.trip?.error?.axis).toBeUndefined()
    expect(WorkerStatusFailure.parse('mode_escalation_denied')).toBe('mode_escalation_denied')
  })

  it('one entry with a failure code this build does not know is an `unknown` failure for that entry, and the rest stays', () => {
    const f = JSON.parse(fx('workers.json'))
    f.threads.trip.state = 'failed'
    f.threads.trip.error = { code: 'something_from_a_newer_mac', detail: 'x', at: '2026-11-01T00:00:00.000Z' }
    const parsed = parseWorkersFile(JSON.stringify(f))
    expect(parsed).not.toBeNull()
    expect(parsed?.threads.trip?.state).toBe('failed')
    expect(parsed?.threads.trip?.error?.code).toBe('unknown')
    expect(parsed?.threads.trip?.error?.detail).toBe('x')
    expect(Object.keys(parsed?.threads ?? {})).toEqual(['trip', 'garden', 'taxes'])
    expect(parsed?.threads.taxes?.error?.code).toBe('resume_missing')
    expect(parsed?.threads.garden?.previous_ids.length).toBe(1)
    expect(WorkerStatusFailure.parse('unknown')).toBe('unknown')
  })

  it('a torn, wrong-version or junk file is null, never a partial read', () => {
    const text = fx('workers.json')
    expect(parseWorkersFile(text.slice(0, text.length / 2))).toBeNull()
    expect(parseWorkersFile(text.replace('"v": 1', '"v": 2'))).toBeNull()
    expect(parseWorkersFile('')).toBeNull()
    expect(parseWorkersFile('[]')).toBeNull()
    const bad = JSON.parse(text)
    bad.threads.trip.tmux = 't-trip; rm -rf ~'
    expect(parseWorkersFile(JSON.stringify(bad))).toBeNull()
    bad.threads.trip.tmux = 't-trip'
    bad.threads['Not A Thread'] = bad.threads.trip
    expect(parseWorkersFile(JSON.stringify(bad))).toBeNull()
  })

  it('the wake file carries message ids only', () => {
    const w = WakeFile.parse(JSON.parse(fx('wake.json')))
    expect(w.message_ids).toHaveLength(2)
    expect(WakeFile.safeParse({ ...w, message_ids: ['hello world'] }).success).toBe(false)
    expect(WakeFile.safeParse({ ...w, message_ids: [] }).success).toBe(false) // a pointer names a message
    expect(WakeFile.parse({ ...w, message_ids: [], action: 'park', reason: 'governor' }).message_ids).toEqual([])
    expect(WakeFile.safeParse({ ...w, text: 'content' }).success).toBe(true) // stripped, never kept
    expect(WakeFile.parse({ ...w, text: 'content' })).not.toHaveProperty('text')
  })

  it('the wake file says who asked for a control, and an unknown asker never drops the wake', () => {
    const w = { v: 1, thread_id: 'trip', message_ids: [], at: '2026-11-12T10:00:00.000Z', reason: 'control' }
    expect(WakeFile.parse({ ...w, action: 'restart', by: 'main' }).by).toBe('main')
    expect(WakeFile.parse({ ...w, action: 'resume', by: 'owner' }).by).toBe('owner')
    const odd = WakeFile.safeParse({ ...w, action: 'restart', by: 'robot' })
    expect(odd.success).toBe(true)
    expect(odd.success && odd.data.by).toBeUndefined()
    expect(odd.success && odd.data.action).toBe('restart')
    expect(WakeFile.parse({ ...w, action: 'park' })).not.toHaveProperty('by') // an older hub's file reads as before
  })
})

describe('frames, errors, meta', () => {
  it('workers.status survives values this build does not know: unknown state, failure, governor, unreadable fields', () => {
    const f = frames['workers.status'] as { status: Record<string, unknown> }
    const r = parseFrame({
      ...f,
      status: {
        ...f.status,
        threads: [{ thread_id: 'trip', state: 'compacting', error: 'disk_full', cwd: 'relative', parked_at: 'soon' }],
        governor: { state: 'throttled', resets_at: 'later' },
      },
    })
    expect(r.ok).toBe(true)
    if (!r.ok || r.frame.type !== 'workers.status') throw new Error('no frame')
    expect(r.frame.status.threads[0]).toMatchObject({ state: 'unknown', error: 'unknown' })
    expect(r.frame.status.governor.state).toBe('unknown')
  })

  it('a workers_status or thread_session_states ready cannot read is dropped alone, never the ready', () => {
    const ready = frames.ready as Record<string, unknown>
    const r = parseFrame(
      { ...ready, workers_status: { nope: 1 }, thread_session_states: 'x' },
      { direction: 'relay_to_app' },
    )
    expect(r.ok).toBe(true)
    if (r.ok && r.frame.type === 'ready') {
      expect(r.frame.workers_status).toBeUndefined()
      expect(r.frame.thread_session_states).toBeUndefined()
    }
  })

  it('thread.session.control is a signed owner frame app → relay → bridge, strict', () => {
    expect(FRAME_TYPES).toContain('thread.session.control')
    expect(OWNER_FRAME_TYPES as readonly string[]).toContain('thread.session.control')
    const f = frames['thread.session.control'] as Record<string, unknown>
    expect(parseFrame(f, { direction: 'app_to_relay' }).ok).toBe(true)
    expect(parseFrame(f, { direction: 'relay_to_bridge' }).ok).toBe(true)
    expect(isFrameFor('bridge_to_relay', f as { type: string })).toBe(false)
    expect(parseFrame({ ...f, extra: 1 }).ok).toBe(false)
    expect(parseFrame({ ...f, action: 'model' }).ok).toBe(false) // never /model in a worker (OPTION-C 6.4)
    for (const action of ['park', 'resume', 'restart', 'fresh']) expect(parseFrame({ ...f, action }).ok).toBe(true)
  })

  it('session.state may say which session it describes; absent = main', () => {
    const s = { session_id: 's', source: 'mod', at: '2026-10-28T15:32:10.120Z' }
    expect(SessionState.parse(s)).not.toHaveProperty('scope')
    expect(SessionState.parse({ ...s, scope: 'main' }).scope).toBe('main')
    expect(SessionState.parse({ ...s, scope: { thread_id: 'trip' } }).scope).toEqual({ thread_id: 'trip' })
    expect(SessionState.safeParse({ ...s, scope: { thread_id: 'trip', x: 1 } }).success).toBe(false)
    expect(SessionKind.safeParse('thread').success).toBe(true)
  })
})

describe('the status line fields on workers.status (and needs_you.resets_at in workers.json)', () => {
  const at = '2026-11-13T12:00:00.000Z'
  it('a value this build cannot read costs only that field, never the item', () => {
    const r = WorkerStatusItem.parse({
      thread_id: 'trip',
      state: 'live',
      needs_you: { kind: '', since: at },
      stopped_why: 'bored',
      turn_started_at: 'yesterday',
      restarts_1h: 99,
      error_at: 5,
    })
    expect(r).toEqual({ thread_id: 'trip', state: 'live' })
    const bad = WorkerStatusItem.parse({
      thread_id: 'trip',
      state: 'live',
      needs_you: { kind: 'x', since: at, resets_at: 'soon' },
    })
    expect(bad.needs_you).toEqual({ kind: 'x', since: at })
    const longStep = WorkerStatusItem.parse({
      thread_id: 'trip',
      state: 'live',
      needs_you: { kind: 'x', since: at, step: 's'.repeat(301) },
    })
    expect(longStep.needs_you).toMatchObject({ kind: 'x', since: at }) // a step this build cannot show costs the step only
    expect(longStep.needs_you?.step).toBeUndefined()
  })
})

describe('workers.status main_needs_you', () => {
  const base = {
    supported: true,
    supervisor_online: true,
    threads: [],
    governor: { state: 'ok' },
    at: '2026-11-13T12:00:00.000Z',
  }
  it('is optional, kept when it fits, and none when it does not, never the frame', () => {
    expect(WorkersStatus.parse(base).main_needs_you).toBeUndefined()
    const ny = { kind: 'sign in', since: '2026-11-13T11:50:00.000Z' }
    expect(WorkersStatus.parse({ ...base, main_needs_you: ny }).main_needs_you).toEqual(ny)
    expect(WorkersStatus.parse({ ...base, main_needs_you: { kind: '' } }).main_needs_you).toBeUndefined()
  })
})

describe('pointer_hold on a workers.json entry (why a session cannot take the owner message right now)', () => {
  const at = '2026-11-13T12:00:00.000Z'
  const entryOf = (extra: Record<string, unknown>) => {
    const r = parseWorkersFile(
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: at, workers_supported: true },
        threads: { trip: { state: 'live', tmux: 't-trip', cwd: '/home/alex/trip', ...extra } },
      }),
    )
    return r?.threads.trip
  }
  it('a reason this build does not know is kept as a string (the reader shows the generic line), never refused', () => {
    expect(entryOf({ pointer_hold: { reason: 'tea_break', since: at } })?.pointer_hold).toEqual({
      reason: 'tea_break',
      since: at,
    })
    expect(strongestPointerHold(['tea_break'])).toBeNull()
  })
  it('a value that does not fit costs only the field, never the entry or the file', () => {
    for (const bad of [{ reason: '', since: at }, { reason: 'draft', since: 'yesterday' }, 'draft', 7, { since: at }])
      expect(entryOf({ pointer_hold: bad })).toMatchObject({ state: 'live' })
    expect(entryOf({ pointer_hold: { reason: 'draft', since: 'yesterday' } })?.pointer_hold).toBeUndefined()
  })
})
