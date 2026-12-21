// gate-reads: apps/bridge/src/sdk-thread/*
// Every change of an SDK session's state goes through moveTo (src/sdk-thread/states.ts): a legal move lands, any other is refused
// and audited as `sdk_bug`, and nothing else in the module assigns a state.
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WORKER_TRANSITIONS, WorkerState, type WorkerStateT } from '@talos-app/protocol'
import {
  FILE_STATE,
  legalSdkMove,
  moveTo,
  SDK_SLOT_STATES,
  SDK_STATES,
  SDK_TRANSITIONS,
  type SdkState,
  stateFromFile,
} from '../../src/sdk-thread/states.ts'

describe('every move of an SDK session', () => {
  it('is one SDK_TRANSITIONS allows, over every pair of states', () => {
    for (const from of SDK_STATES)
      for (const to of SDK_STATES) {
        const audits: Array<[string, Record<string, string> | undefined]> = []
        const w = { id: 'trip', state: from as SdkState }
        const ok = moveTo(w, to, (e, f) => void audits.push([e, f]))
        if (from === to || SDK_TRANSITIONS[from].includes(to)) {
          expect(ok).toBe(true)
          expect(w.state).toBe(to)
          expect(audits).toEqual([])
        } else {
          expect(ok).toBe(false)
          expect(w.state).toBe(from)
          expect(audits).toEqual([['sdk_bug', { thread: 'trip', from, to }]])
        }
      }
  })

  it('has a table that names every state and only known ones', () => {
    expect(Object.keys(SDK_TRANSITIONS).sort()).toEqual([...SDK_STATES].sort())
    for (const to of Object.values(SDK_TRANSITIONS).flat()) expect(SDK_STATES).toContain(to)
  })

  it('cannot skip the way out: parked and failed never go straight to running, nothing leaves off but a start', () => {
    expect(legalSdkMove('parked', 'running')).toBe(false)
    expect(legalSdkMove('failed', 'running')).toBe(false)
    expect(legalSdkMove('off', 'running')).toBe(false)
    expect(legalSdkMove('off', 'idle')).toBe(false)
    expect(SDK_TRANSITIONS.off).toEqual(['starting'])
  })

  it('says each state in workers.json’s own words, every one a move the pane engine’s table has too', () => {
    for (const s of SDK_STATES) expect(WorkerState.options).toContain(FILE_STATE[s])
    for (const from of SDK_STATES)
      for (const to of SDK_TRANSITIONS[from]) {
        // a crash parks a live session at once; a start that goes straight to a turn is starting -> busy
        const a: WorkerStateT = FILE_STATE[from]
        const b: WorkerStateT = FILE_STATE[to]
        const known =
          a === b ||
          WORKER_TRANSITIONS[a].includes(b) ||
          (a === 'starting' && b === 'live') ||
          (a === 'starting' && b === 'busy')
        expect(known).toBe(true)
      }
  })

  it('reads every file state back to an SDK state, and a slot is held by exactly the states with a child', () => {
    for (const s of WorkerState.options) expect(SDK_STATES).toContain(stateFromFile(s))
    expect(stateFromFile('live')).toBe('idle')
    expect(stateFromFile('busy')).toBe('running')
    expect([...SDK_SLOT_STATES].sort()).toEqual(['idle', 'running', 'starting', 'stopping'])
  })

  it('has no other file in the module that assigns a state', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../../src/sdk-thread')
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts') && n !== 'states.ts')) {
      const text = readFileSync(join(dir, f), 'utf8')
      expect(text.match(/\.state\s*=[^=]/g) ?? [], f).toEqual([])
    }
  })
})
