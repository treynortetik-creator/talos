// Every change of a thread session's state goes through transitions.ts: a legal move lands, any other is refused and audited, and
// nothing else in the module assigns a state.
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WORKER_TRANSITIONS, type WorkerEntryT, WorkerState, type WorkerStateT } from '@talos-app/protocol'
import { enterAt, legalMove, moveTo } from '../../src/worker-lifecycle/transitions.ts'

const STATES = WorkerState.options as readonly WorkerStateT[]
const entry = (state: WorkerStateT): WorkerEntryT =>
  enterAt(state, {
    session_id: null,
    previous_ids: [],
    tmux: 't-trip',
    pane_pid: 0,
    cwd: '/home/alex/trip',
    model: 'inherit',
    started_at: null,
    last_turn_at: null,
    parked_at: null,
    restarts: [],
    error: null,
  })

describe('every move of a session', () => {
  it('is one WORKER_TRANSITIONS allows, over every pair of states', () => {
    for (const from of STATES)
      for (const to of STATES) {
        const audits: Array<[string, Record<string, string> | undefined]> = []
        const w = { id: 'trip', entry: entry(from) }
        const ok = moveTo(w, to, (e, f) => audits.push([e, f]))
        const allowed = from === to || WORKER_TRANSITIONS[from].includes(to)
        expect(ok, `${from} -> ${to}`).toBe(allowed)
        expect(legalMove(from, to), `${from} -> ${to}`).toBe(WORKER_TRANSITIONS[from].includes(to))
        expect(w.entry.state, `${from} -> ${to}`).toBe(allowed ? to : from)
        expect(audits, `${from} -> ${to}`).toEqual(allowed ? [] : [['worker_bug', { thread: 'trip', from, to }]])
      }
  })

  it('a restart goes through park: live to starting is refused', () => {
    expect(legalMove('live', 'parking')).toBe(true)
    expect(legalMove('live', 'starting')).toBe(false)
  })

  it('a state the table does not know cannot be entered at', () => {
    expect(() => enterAt('bogus' as WorkerStateT, entry('off'))).toThrow('not a session state')
    expect(() => enterAt('__proto__' as WorkerStateT, entry('off'))).toThrow('not a session state')
    for (const s of STATES) expect(enterAt(s, entry('off')).state).toBe(s)
  })

  it('an illegal move leaves the rest of the entry as it was', () => {
    const w = { id: 'trip', entry: { ...entry('off'), pane_pid: 77 } }
    expect(moveTo(w, 'live', () => {})).toBe(false)
    expect(w.entry).toEqual({ ...entry('off'), pane_pid: 77 })
  })
})

describe('no other file writes a state', () => {
  it('only transitions.ts assigns entry.state or builds an entry at a state', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../../src/worker-lifecycle')
    const states = '(off|starting|live|busy|parking|parked|failed|stopping)'
    const bad = new RegExp(String.raw`entry\.state\s*=[^=]|\bstate:\s*(to\b|'${states}')`)
    const found: string[] = []
    for (const f of readdirSync(dir))
      if (f.endsWith('.ts') && f !== 'transitions.ts')
        readFileSync(join(dir, f), 'utf8')
          .split('\n')
          .forEach((line, i) => {
            if (!line.trimStart().startsWith('//') && bad.test(line)) found.push(`${f}:${i + 1}: ${line.trim()}`)
          })
    expect(found).toEqual([])
  })
})
