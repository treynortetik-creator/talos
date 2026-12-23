// The thread SDK Main's running turn answers (#1544): read_inbound notes it beside the live file with the turn's epoch, and the state
// Main publishes carries it as `turn_thread_id` only while that same turn is busy.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionState } from '@talos-app/protocol'
import { MAIN_LIVE_FILE, noteMainTurnThread, sdkMainState } from '../src/main-wake.ts'

const NOW = Date.parse('2026-12-13T12:00:00.000Z')
const EPOCH = '0b6f6a5e-5d0a-4b53-9d5e-3f1d2c7a9e11'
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

describe('SDK Main state carries the thread of the running turn', () => {
  test('busy: turn_thread_id is there, and the state still parses', () => {
    const h = home({ epoch: EPOCH, busy: true })
    noteMainTurnThread(h, 'side')
    const s = sdkMainState(h, NOW)?.state
    expect(s?.turn_thread_id).toBe('side')
    expect(SessionState.safeParse(s).success).toBe(true)
  })
})

describe('idle Main while a command it moved to the background still runs (#1660)', () => {
  test('says busy under a turn id of its own form, with Stop only, and the thread the last turn answered', () => {
    const s = sdkMainState(home({ epoch: EPOCH, busy: false, tasks: 2, moved: 1, movedThread: 'side' }), NOW)
    expect(s?.state).toMatchObject({
      busy: true,
      capabilities: ['stop'],
      turn_id: `moved:${EPOCH}`,
      turn_thread_id: 'side',
    })
    expect(s?.moved).toBe(true)
    expect(s?.tasks).toBe(false) // the idle Stop-for-all is not offered beside it: this Stop ends the moved commands only
    expect(`moved:${EPOCH}`.length).toBeLessThanOrEqual(64) // SessionState's limit for a turn id
    expect(SessionState.safeParse(s?.state).success).toBe(true)
  })
})
