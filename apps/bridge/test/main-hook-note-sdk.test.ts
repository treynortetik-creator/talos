// Main's permission hook when Main runs on the SDK (#236): the hook note is kept only when the SDK child the bridge sits under is a live child
// of the supervisor that workers.json records, and Main's configured runtime is sdk. The pane path (a bridge that is not Main-on-SDK) is
// unchanged. Process ancestry is faked through the same seams the pane tests use (the parent lookup, and whether a pid is alive).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeContext } from '../src/context.ts'
import { noteMainHook } from '../src/permission/main-hook-note.ts'
import { processStartTime } from '../src/proc-identity.ts'
import { clearMainLive } from '../src/sdk-thread/main-ask-proof.ts'

const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const SUP = 4100 // the recorded supervisor
const CLAUDE = 4200 // the SDK child: the bridge's parent, the first of its session pids
const HOOK = 4300
const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function world(
  o: {
    runtime?: 'sdk' | 'cli'
    mainSdk?: boolean
    heartbeat?: string
    noWorkers?: boolean
    /** The child pid the live record names (default CLAUDE); 'none': no live record at all. */
    live?: number | 'none'
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'talos-hooknote-'))
  roots.push(home)
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({ agent_dir: home, main: { runtime: o.runtime ?? 'sdk' }, session: { id: SESSION } }),
  )
  if (!o.noWorkers)
    writeFileSync(
      join(home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: SUP, heartbeat_at: o.heartbeat ?? new Date().toISOString(), workers_supported: true },
        threads: {},
      }),
    )
  if (o.live !== 'none') {
    mkdirSync(join(home, 'workers', '_main'), { recursive: true })
    writeFileSync(
      join(home, 'workers', '_main', 'live.json'),
      JSON.stringify({ v: 1, nonce: 'n'.repeat(32), child: o.live ?? CLAUDE }),
    )
  }
  const kv = new Map<string, string>()
  const ctx = {
    env: { home, userHome: home, mainSdk: o.mainSdk ?? true },
    paths: { home },
    clock: { now: () => Date.now() },
    mod: { liveState: () => null },
    store: { kvGet: (k: string) => kv.get(k), kvSet: (k: string, v: string) => void kv.set(k, v), kvDelete: () => {} },
    log: { warn: () => {}, info: () => {}, security: () => {} },
  } as unknown as BridgeContext
  return { ctx, kv, home }
}

const req = { tool_name: 'Bash', tool_input: {}, pid: CLAUDE, peer_pid: HOOK, session_id: SESSION }
const none = { decision: 'none', reason: 'unreadable' } as never
const recorded = (kv: Map<string, string>) => [...kv.values()].some((v) => v.includes(SESSION))
const alive = (live: number[]) => (pid: number) => live.includes(pid)

/** hook -> claude -> supervisor, as it stands when the SDK child is the supervisor's own. */
const TREE = new Map<number, number>([
  [HOOK, CLAUDE],
  [CLAUDE, SUP],
])
const note = (w: ReturnType<typeof world>, parents: Map<number, number>, live = [SUP, CLAUDE, HOOK], r = req) =>
  noteMainHook(w.ctx, r as never, none, [CLAUDE], (p) => parents.get(p), { alive: alive(live) })

describe('Main on the SDK: the hook note', () => {
  test('the SDK child under the recorded supervisor is accepted', () => {
    const w = world()
    note(w, TREE)
    expect(recorded(w.kv)).toBe(true)
  })

  test('the next hook rechecks the live record after the host stops', () => {
    const w = world()
    note(w, TREE)
    expect(recorded(w.kv)).toBe(true)
    w.kv.clear()
    clearMainLive(w.home)
    note(w, TREE)
    expect(recorded(w.kv)).toBe(false)
  })

  test('an SDK child whose parent is not the recorded supervisor (a forged ancestry) is refused', () => {
    const w = world()
    note(
      w,
      new Map([
        [HOOK, CLAUDE],
        [CLAUDE, 777], // some other process, which is not the recorded supervisor
        [777, 1],
      ]),
    )
    expect(recorded(w.kv)).toBe(false)
  })

  test('a recorded supervisor that is dead is refused, even when the chain names its pid', () => {
    const w = world()
    note(w, TREE, [CLAUDE, HOOK])
    expect(recorded(w.kv)).toBe(false)
  })

  test('a reused supervisor pid is refused: the child was reparented, so its parent is no longer that pid', () => {
    const w = world()
    // the real supervisor died, the child went to init, and an unrelated process now holds the recorded pid
    note(
      w,
      new Map([
        [HOOK, CLAUDE],
        [CLAUDE, 1],
      ]),
    )
    expect(recorded(w.kv)).toBe(false)
  })

  test('a stale heartbeat (no live supervisor on record) is refused', () => {
    const w = world({ heartbeat: new Date(Date.now() - 600_000).toISOString() })
    note(w, TREE)
    expect(recorded(w.kv)).toBe(false)
  })

  test('no workers.json at all is refused', () => {
    const w = world({ noWorkers: true })
    note(w, TREE)
    expect(recorded(w.kv)).toBe(false)
  })

  test('the child of the live supervisor.lock holder (the Mac helper) is accepted while workers.json names the app', () => {
    const tree = new Map([
      [HOOK, CLAUDE],
      [CLAUDE, process.pid], // this process stands for the helper, SUP for the app
    ])
    const kept = (start?: string | null) => {
      const w = world()
      if (start !== undefined)
        writeFileSync(join(w.home, 'supervisor.lock'), JSON.stringify({ pid: process.pid, start }))
      note(w, tree, [SUP, CLAUDE, HOOK, process.pid])
      return recorded(w.kv)
    }
    expect(kept()).toBe(false) // no lock
    expect(kept('another-start')).toBe(false) // a dead holder's lock
    expect(kept(processStartTime(process.pid))).toBe(true)
  })

  test('a sibling is refused: the hook sits right under CLAUDE (the hop check passes), but the live record names another child', () => {
    const w = world({ live: 4500 }) // the supervisor's Main child is 4500; CLAUDE is a sibling under the same supervisor
    note(
      w,
      new Map([
        [HOOK, CLAUDE],
        [CLAUDE, SUP],
        [4500, SUP],
      ]),
      [SUP, CLAUDE, HOOK, 4500],
    )
    expect(recorded(w.kv)).toBe(false)
  })

  test("CLAUDE's parent is a sibling, not the supervisor: refused although the record names CLAUDE", () => {
    const w = world()
    note(
      w,
      new Map([
        [HOOK, CLAUDE],
        [CLAUDE, 4500],
        [4500, SUP],
      ]),
    )
    expect(recorded(w.kv)).toBe(false)
  })

  test('supervisor, Main claude, bash, nested claude: the nested claude is not the recorded child', () => {
    const w = world({ live: 4210 }) // Main's claude is 4210 (under the supervisor); the bridge sits under a nested claude, CLAUDE
    note(
      w,
      new Map([
        [HOOK, CLAUDE],
        [CLAUDE, 4220], // bash
        [4220, 4210],
        [4210, SUP],
      ]),
      [SUP, CLAUDE, HOOK, 4210, 4220],
    )
    expect(recorded(w.kv)).toBe(false)
  })

  test('no live record (the host is stopped or never started): refused', () => {
    const w = world({ live: 'none' })
    note(w, TREE)
    expect(recorded(w.kv)).toBe(false)
  })

  test('a config that now says cli does not matter while the host is live (the record is what runs)', () => {
    const w = world({ runtime: 'cli' })
    note(w, TREE)
    expect(recorded(w.kv)).toBe(true)
  })

  test("a nested claude's hook under the SDK child is still refused (the hop limit holds)", () => {
    const w = world()
    note(
      w,
      new Map([
        [HOOK, 4400],
        [4400, 4410],
        [4410, CLAUDE],
        [CLAUDE, SUP],
      ]),
    )
    expect(recorded(w.kv)).toBe(false)
  })
})

describe('the pane path is unchanged', () => {
  test('a bridge that is not Main-on-SDK keeps the old rule, whatever the supervisor record says', () => {
    const w = world({ mainSdk: false, noWorkers: true, runtime: 'cli' })
    // under the tmux pane the claude's parent is nowhere near the supervisor
    note(w, new Map([[HOOK, CLAUDE]]), [])
    expect(recorded(w.kv)).toBe(true)
  })

  test('the pane path still refuses a sibling', () => {
    const w = world({ mainSdk: false })
    note(w, new Map([[HOOK, 4500]]))
    expect(recorded(w.kv)).toBe(false)
  })
})
