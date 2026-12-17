// The thread SDK Main's running turn answers (#1544): read_inbound notes it beside the live file with the turn's epoch, and the state
// Main publishes carries it as `turn_thread_id` only while that same turn is busy.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionState } from '@talos-app/protocol'
import { MAIN_LIVE_FILE, noteMainTurnThread, sdkMainState, turnThreadOf, withSdkMainTurn } from '../src/main-wake.ts'

const NOW = Date.parse('2026-12-13T12:00:00.000Z')
const EPOCH = '0b6f6a5e-5d0a-4b53-9d5e-3f1d2c7a9e11'
const NEXT = '9c1d4e7f-2a3b-4c5d-8e6f-7a8b9c0d1e2f'
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function home(live: Record<string, unknown>) {
  const h = mkdtempSync(join(tmpdir(), 'main-turn-thread-'))
  dirs.push(h)
  mkdirSync(join(h, 'run'), { recursive: true })
  writeFileSync(join(h, MAIN_LIVE_FILE), JSON.stringify({ pid: 1, at: NOW, session: 'main-1', ...live }))
  return h
}
const owner = (thread: string, over: Record<string, unknown> = {}) => ({
  meta: { trust: 'owner', kind: 'text', thread_id: thread, ...over },
})

describe('turnThreadOf', () => {
  test('the newest owner text decides; agent rows and other kinds do not', () => {
    expect(
      turnThreadOf([owner('a'), owner('b'), owner('c', { trust: 'agent' }), owner('d', { kind: 'card_action' })]),
    ).toBe('b')
    expect(turnThreadOf([owner('c', { trust: 'agent' })])).toBeUndefined()
  })

  test('R3-2: an owner message that carries files (kind file, attachment only or with words) names its thread too', () => {
    expect(turnThreadOf([owner('a'), owner('pics', { kind: 'file' })])).toBe('pics')
    expect(turnThreadOf([owner('pics', { kind: 'file' })])).toBe('pics')
    expect(turnThreadOf([owner('pics', { kind: 'file', trust: 'agent' })])).toBeUndefined()
  })
})

describe('the state while Main is idle with background tasks', () => {
  test('stays idle, lists stop beside compact, and has nothing a turn Stop needs', () => {
    const h = home({ epoch: EPOCH, busy: false, tasks: 3 })
    const s = sdkMainState(h, NOW)
    expect(s?.tasks).toBe(true)
    expect(s?.state).toMatchObject({ busy: false, capabilities: ['compact', 'stop'] })
    expect(s?.state.turn_id).toBeUndefined() // an app that shows Stop only for busy and a turn_id still hides it
    expect(Object.keys(s?.state ?? {}).filter((k) => /^bg_|task/.test(k))).toEqual([]) // no new field
    expect(SessionState.safeParse(s?.state).success).toBe(true)
  })
  test('is the plain idle state with no tasks, in a running turn, or with no epoch', () => {
    for (const live of [
      { epoch: EPOCH, busy: false },
      { epoch: EPOCH, busy: false, tasks: 0 },
    ]) {
      const s = sdkMainState(home(live), NOW)
      expect(s?.tasks).toBe(false)
      expect(s?.state).toMatchObject({ busy: false, capabilities: ['compact'] })
    }
    const busy = sdkMainState(home({ epoch: EPOCH, busy: true, tasks: 2 }), NOW)
    expect(busy?.state).toMatchObject({ busy: true, capabilities: ['stop'], turn_id: EPOCH })
    expect(busy?.tasks).toBe(false)
    expect(sdkMainState(home({ tasks: 2 }), NOW)?.state).toMatchObject({ capabilities: [] })
  })
})

describe('SDK Main state carries the thread of the running turn', () => {
  test('busy: turn_thread_id is there, and the state still parses', () => {
    const h = home({ epoch: EPOCH, busy: true })
    noteMainTurnThread(h, 'side')
    const s = sdkMainState(h, NOW)?.state
    expect(s?.turn_thread_id).toBe('side')
    expect(SessionState.safeParse(s).success).toBe(true)
  })

  test('R3-3: a second read in the same turn keeps the first thread, a new turn takes its own', () => {
    const h = home({ epoch: EPOCH, busy: true })
    noteMainTurnThread(h, 'side')
    noteMainTurnThread(h, 'general')
    expect(sdkMainState(h, NOW)?.state.turn_thread_id).toBe('side')
    writeFileSync(
      join(h, MAIN_LIVE_FILE),
      JSON.stringify({ pid: 1, at: NOW, session: 'main-1', epoch: NEXT, busy: true }),
    )
    noteMainTurnThread(h, 'general')
    expect(sdkMainState(h, NOW)?.state.turn_thread_id).toBe('general')
  })

  test('idle: it is dropped', () => {
    const h = home({ epoch: EPOCH, busy: true })
    noteMainTurnThread(h, 'side')
    writeFileSync(
      join(h, MAIN_LIVE_FILE),
      JSON.stringify({ pid: 1, at: NOW, session: 'main-1', epoch: EPOCH, busy: false }),
    )
    expect(sdkMainState(h, NOW)?.state.turn_thread_id).toBeUndefined()
  })

  test('a later turn does not inherit the earlier turn’s thread', () => {
    const h = home({ epoch: EPOCH, busy: true })
    noteMainTurnThread(h, 'side')
    writeFileSync(
      join(h, MAIN_LIVE_FILE),
      JSON.stringify({ pid: 1, at: NOW, session: 'main-1', epoch: NEXT, busy: true }),
    )
    expect(sdkMainState(h, NOW)?.state.turn_thread_id).toBeUndefined()
  })

  test('a live mod’s state takes the thread from the SDK host', () => {
    const h = home({ epoch: EPOCH, busy: true })
    noteMainTurnThread(h, 'side')
    const sdk = sdkMainState(h, NOW)?.state
    const mod = { ...sdk, source: 'mod' as const, busy: false, capabilities: [] }
    expect(withSdkMainTurn(mod as never, sdk)?.turn_thread_id).toBe('side')
  })

  test('R4-1: the merged state says scope main (its turn is the SDK’s), and still parses', () => {
    const h = home({ epoch: EPOCH, busy: true })
    const sdk = sdkMainState(h, NOW)?.state
    const mod = { ...sdk, source: 'mod' as const, scope: undefined, busy: false, capabilities: [] }
    delete (mod as { scope?: unknown }).scope
    const merged = withSdkMainTurn(mod as never, sdk)
    expect(merged?.scope).toBe('main')
    expect(merged?.source).toBe('mod')
    expect(SessionState.safeParse(merged).success).toBe(true)
  })
})
