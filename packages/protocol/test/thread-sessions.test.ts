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
  clearUnswitchedSessions,
  DedicatedConfig,
  DedicatedConfigStrict,
  dedicatedPatchIssue,
  NEVER_DEDICATED_THREADS,
  parseFrame,
  parseWorkersFile,
  sessionFieldsIssue,
  Thread,
  threadSessionMode,
  WorkerStatusFailure,
  WorkerStatusItem,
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
      governor: { five_hour: 80, weekly: 90, park_all: 95, on: true },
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

  it('with no switch written, no thread is on its own session: a leftover reads shared', () => {
    const { dedicated: _none, ...cfg } = AgentConfig.parse(loadExample('default'))
    const c = { ...cfg, threads: [...cfg.threads, { ...base, session: 'dedicated' as const }] }
    const cleared = clearUnswitchedSessions(c)
    expect(cleared.threads.find((t) => t.id === 'trip')?.session).toBe('shared')
    expect(clearUnswitchedSessions(cleared)).toBe(cleared) // nothing left: the same object
  })
})

describe('checkWorkerCwd (lexical half; the bridge adds realpath and exists)', () => {
  const roots = { home: '/Users/example', talosHome: '/Users/example/.talos-app' }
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
