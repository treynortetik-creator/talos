// The scoped session.state of a thread's own session (router/worker-context.ts) says whether the owner's Stop reaches it: an SDK
// thread lists `stop` (and its turn, while one runs); a pane thread's state lists nothing, as before, so the mod rule for panes
// (checkSessionControl wants source `mod`) is untouched.
import { describe, expect, test } from 'bun:test'
import { checkSessionControl, type SessionStateT, type WorkersFileT } from '@talos-app/protocol'
import { WorkerContextFeed } from '../src/router/worker-context.ts'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const TURN = '2026-12-04T11:59:30.000Z'

function states(threads: Record<string, Record<string, unknown>>): Map<string, SessionStateT> {
  const file = {
    v: 1,
    supervisor: { pid: 1, heartbeat_at: new Date(NOW).toISOString(), workers_supported: true },
    unavailable: [],
    threads: Object.fromEntries(
      Object.entries(threads).map(([id, e]) => [
        id,
        { session_id: SID, tmux: `t-${id}`, pane_pid: 0, cwd: '/home/alex/trip', error: null, ...e },
      ]),
    ),
  } as unknown as WorkersFileT
  const feed = new WorkerContextFeed({
    claudeDir: () => '/home/alex/.claude',
    talosHome: '/home/alex/talos',
    now: () => NOW,
  })
  const out = new Map<string, SessionStateT>()
  feed.tick(
    file,
    () => true,
    (s) => void out.set((s.scope as { thread_id: string }).thread_id, s),
  )
  return out
}

describe('the capability an SDK thread advertises', () => {
  test('an SDK thread in a turn lists stop, is busy, and names its turn', () => {
    const s = states({ sdk: { state: 'busy', runtime: 'sdk', turn_started_at: TURN } }).get('sdk')
    expect(s?.capabilities).toEqual(['stop'])
    expect(s?.busy).toBe(true)
    expect(s?.turn_id).toBe(TURN)
  })

  test('an idle SDK thread lists stop but is not busy', () => {
    const s = states({ sdk: { state: 'live', runtime: 'sdk' } }).get('sdk')
    expect(s?.capabilities).toEqual(['stop'])
    expect(s?.busy).toBeUndefined()
    expect(s?.turn_id).toBeUndefined()
  })

  test('a pane thread lists nothing, busy or not, and the mod rule still refuses a stop for it', () => {
    const s = states({ pane: { state: 'busy', turn_started_at: TURN } }).get('pane')
    expect(s?.capabilities).toEqual([])
    expect(s?.busy).toBeUndefined()
    const verdict = checkSessionControl(
      { action: 'stop', ts: new Date(NOW).toISOString(), turn_id: TURN },
      { now: NOW, state: s, inventory: undefined, allowedModels: [] },
    )
    expect(verdict).toMatchObject({ ok: false, code: 'capability_missing' })
  })
})
