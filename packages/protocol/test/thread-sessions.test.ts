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
  dedicatedPatchIssue,
  NEVER_DEDICATED_THREADS,
  parseWorkersFile,
  threadSessionMode,
} from '../src/index.ts'
import { loadExample } from './helpers.ts'

const OC = join(import.meta.dirname, '..', 'fixtures', 'option-c')
const fx = (name: string) => readFileSync(join(OC, name), 'utf8')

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
