// The pane engine's side of a switch back to cli (switch.ts takeFromSdk): a session id the SDK runner left is taken only by a thread no pane
// holds. A pane awaiting adoption, or a live pane, keeps its own session id and the hand-over file stays for later.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerEntryT } from '@talos-app/protocol'
import { FAKE_THREAD } from '@talos-app/testkit'
import { giveSession, peekHandoff } from '../../src/worker-lifecycle/index.ts'
import { takeFromSdk } from '../../src/worker-lifecycle/switch.ts'
import { blankWorker } from '../../src/worker-lifecycle/worker-blank.ts'
import type { WorkerRuntime } from '../../src/worker-lifecycle/worker-types.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

const OLD = 'aaaaaaaa-0000-4000-8000-00000000000a'
const NEW = 'bbbbbbbb-0000-4000-8000-00000000000b'
const entry = (over: Partial<WorkerEntryT>): WorkerEntryT => ({
  state: 'off',
  session_id: OLD,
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
  ...over,
})

function run(w: WorkerRuntime, pending: boolean) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-takesdk-')))
  homes.push(home)
  giveSession(home, 'trip', NEW, false)
  const changed = takeFromSdk({
    home,
    known: [{ ...FAKE_THREAD, id: 'trip' }],
    sdkOwns: () => false,
    get: () => w,
    make: () => w,
    pending: () => pending,
    publish: () => {},
    wallMs: () => 0,
  })
  return { changed, home }
}

describe('takeFromSdk never overwrites the session id of a pane that holds the thread', () => {
  it('takes the id when nothing holds the thread (the control case)', () => {
    const w = blankWorker('trip', entry({}))
    const r = run(w, false)
    expect(r.changed).toBe(true)
    expect(w.entry.session_id).toBe(NEW)
    expect(w.entry.previous_ids).toEqual([OLD])
    expect(peekHandoff(r.home, 'trip')).toBeNull()
  })

  it('leaves a pane awaiting adoption alone: its id is kept and the file stays', () => {
    const w = blankWorker('trip', entry({}))
    const r = run(w, true)
    expect(r.changed).toBe(false)
    expect(w.entry.session_id).toBe(OLD)
    expect(peekHandoff(r.home, 'trip')?.sessionId).toBe(NEW)
  })

  it('leaves a live pane alone: its id is kept and the file stays', () => {
    const w = blankWorker('trip', entry({ state: 'live', pane_pid: 4242 }))
    const r = run(w, false)
    expect(r.changed).toBe(false)
    expect(w.entry.session_id).toBe(OLD)
    expect(peekHandoff(r.home, 'trip')?.sessionId).toBe(NEW)
  })
})
