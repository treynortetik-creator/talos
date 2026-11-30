// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: sub-threads: their start, their folders and their parent. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_TIMING, type WorkerThread } from '@talos-app/protocol'
import { dedicatedThreads } from '../../src/supervisor/workers-wiring.ts'
import { wantedFolder } from '../../src/worker-lifecycle/worker-launch.ts'
import { live, setup, TRIP } from './harness.ts'
import { dirs, useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('a sub-thread’s start (P3d5, part B)', () => {
  const WORK: WorkerThread = { ...TRIP, id: 'work', cwd: '/home/alex/work' }
  const sub = (o: Partial<WorkerThread> = {}, refusal: string | null = null): WorkerThread => ({
    ...TRIP,
    id: 'bug',
    cwd: '/home/alex/work/bug',
    parentCwd: '/home/alex/work',
    sub: { parentId: 'work', ownCwd: true, refusal, unreadable: {} },
    ...o,
  })
  it('one the rules refuse fails start_failed with their reason, before any folder is looked at', async () => {
    const x = setup({ threads: [WORK, sub({ cwd: WORK.cwd }, 'the parent thread is not there any more')] })
    await live(x, 'work')
    await x.m.start('bug')
    expect(x.m.state('bug')).toBe('failed')
    expect(x.m.entry('bug')?.error).toMatchObject({
      code: 'start_failed',
      detail: 'the parent thread is not there any more',
    })
  })
  it('one at its parent’s own folder is refused as such, never folder_claimed (never a wait for the parent)', async () => {
    const x = setup({ threads: [WORK, sub({ cwd: `${WORK.cwd}/` })] })
    await live(x, 'work')
    await x.m.start('bug')
    expect(x.m.entry('bug')?.error?.code).toBe('start_failed')
    expect(x.m.entry('bug')?.error?.detail).toStartWith('sub-thread folder:')
  })
  /** A real parent folder: the sub-thread check resolves what exists. */
  const realParent = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sub-')))
    dirs.push(d)
    return { work: { ...WORK, cwd: d }, bug: sub({ cwd: join(d, 'bug'), parentCwd: d }) }
  }
  it('one inside its parent’s folder starts beside the parent’s session', async () => {
    const r = realParent()
    const x = setup({ threads: [r.work, r.bug] })
    await live(x, 'work')
    await x.m.start('bug')
    expect(x.m.state('bug')).toBe('starting')
  })
  it('a model or effort it set that is not valid is said once per start', async () => {
    const r = realParent()
    const bug = { ...r.bug, sub: { parentId: 'work', ownCwd: true, refusal: null, unreadable: { model: '7' } } }
    const x = setup({ threads: [bug] })
    await live(x, 'bug')
    expect(x.audit.filter(([e]) => e === 'thread_session_sub')).toEqual([
      ['thread_session_sub', { thread: 'bug', setting: 'model', unreadable: '7', taken: 'not set' }],
    ])
  })
})

describe('a sub-thread that shares its parent’s folder (subthreads_shared_folder)', () => {
  const WORK: WorkerThread = { ...TRIP, id: 'work', cwd: '/home/alex/work' }
  const kid = (id: string, o: Partial<WorkerThread> = {}, parentId = 'work'): WorkerThread => ({
    ...TRIP,
    id,
    cwd: WORK.cwd,
    parentCwd: null,
    sub: { parentId, ownCwd: false, shares: true, refusal: null, unreadable: {} },
    ...o,
  })
  it('starts beside its parent in the same folder, and so do its siblings: one family, no folder_claimed', async () => {
    const x = setup({ threads: [WORK, kid('bug'), kid('fix')] })
    await live(x, 'work')
    await x.m.start('bug')
    expect(x.m.state('bug')).toBe('starting')
    await x.m.start('fix')
    expect(x.m.state('fix')).toBe('starting')
  })
  it('and the parent may start after its child', async () => {
    const x = setup({ threads: [WORK, kid('bug')] })
    await live(x, 'bug')
    await x.m.start('work')
    expect(x.m.state('work')).toBe('starting')
  })
  it('still claimed against everyone else: an unrelated thread, a child of another parent, a sibling with the same subfolder', async () => {
    const other: WorkerThread = { ...TRIP, id: 'other', cwd: WORK.cwd }
    const x = setup({ threads: [WORK, kid('bug'), other] })
    await live(x, 'work')
    await x.m.start('other')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
    // a child of ANOTHER parent that names this folder is no sibling
    const stray = kid('stray', {}, 'elsewhere')
    const y = setup({ threads: [WORK, stray] })
    await live(y, 'work')
    await y.m.start('stray')
    expect(y.m.entry('stray')?.error?.code).toBe('folder_claimed')
    // two children with the same SUBfolder (their own, not shared) are claimed against each other
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-fam-')))
    dirs.push(d)
    const own = (id: string): WorkerThread => ({
      ...TRIP,
      id,
      cwd: join(d, 'same'),
      parentCwd: d,
      sub: { parentId: 'work', ownCwd: true, refusal: null, unreadable: {} },
    })
    const z = setup({ threads: [{ ...WORK, cwd: d }, own('a'), own('b')] })
    await live(z, 'a')
    await z.m.start('b')
    expect(z.m.entry('b')?.error?.code).toBe('folder_claimed')
  })
  it('a running one is never parked as outside: no parent folder is judged against it', async () => {
    const x = setup({ threads: [WORK, kid('bug')] })
    await live(x, 'work')
    await live(x, 'bug')
    for (let i = 0; i < WORKER_TIMING.launch_change_settle_s + 5; i++) await x.tick()
    expect(x.m.state('bug')).toBe('live')
    expect(x.m.state('work')).toBe('live')
  })
})

describe('a sub-thread moved to a subfolder not made yet (P3d5, part B review)', () => {
  const world = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-subm-')))
    dirs.push(d)
    mkdirSync(join(d, 'a'))
    const threads: WorkerThread[] = [
      {
        ...TRIP,
        id: 'bug',
        cwd: join(d, 'a'),
        parentCwd: d,
        sub: { parentId: 'work', ownCwd: true, refusal: null, unreadable: {} },
      },
    ]
    const move = () => {
      threads[0] = { ...(threads[0] as WorkerThread), cwd: join(d, 'b') }
    }
    return { d, threads, move }
  }
  it('parked: the next start is a fresh conversation there, never a resume of the old one', async () => {
    const w = world()
    const x = setup({ threads: w.threads, saved: () => true, realFolder: wantedFolder })
    await live(x, 'bug')
    const sid = x.m.entry('bug')?.session_id as string
    await x.m.park('bug')
    x.host('bug').exit(0)
    await x.tick()
    w.move()
    await x.m.start('bug')
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(x.m.entry('bug')?.previous_ids).toEqual([sid])
  })
  it('running: the change restarts it, as for any new folder', async () => {
    const w = world()
    const x = setup({ threads: w.threads, saved: () => true, realFolder: wantedFolder })
    await live(x, 'bug')
    w.move()
    await x.tick()
    await x.tick(WORKER_TIMING.launch_change_settle_s)
    expect(x.m.state('bug')).toBe('stopping')
  })
})

describe('the agent folder is shared (P3d5, part B; the Mac’s rule)', () => {
  it('two thread sessions in the agent folder both start; any other folder is still one session', async () => {
    const A = (id: string): WorkerThread => ({ ...TRIP, id, cwd: '/home/alex/agent' })
    const x = setup({ threads: [A('a'), A('b')], agentDir: '/home/alex/agent' })
    await live(x, 'a')
    await x.m.start('b')
    expect(x.m.state('b')).toBe('starting')
    const y = setup({ threads: [A('a'), A('b')] }) // no agent folder known: no exemption
    await live(y, 'a')
    await y.m.start('b')
    expect(y.m.entry('b')?.error?.code).toBe('folder_claimed')
  })
})

describe('a sub-thread’s launch follows its parent (P3d5, part C)', () => {
  const SETTLE = WORKER_TIMING.launch_change_settle_s
  it('the parent narrowing its MCP list restarts the running sub-thread with the cut list', async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-subc-')))
    dirs.push(d)
    const cfg = {
      default_thread: 'general',
      dedicated: { enabled: true },
      threads: [
        { id: 'general', kind: 'fixed' },
        { id: 'work', kind: 'user', session: 'dedicated', session_opts: { cwd: d, mcp_allow: ['a', 'b'] } },
        { id: 'bug', kind: 'user', session: 'dedicated', parent_id: 'work', session_opts: { cwd: join(d, 'bug') } },
      ],
    }
    const x = setup({ threads: undefined, saved: () => true })
    x.setThreads(() => (dedicatedThreads(cfg, '/home/alex/agent') ?? []).filter((t) => t.id === 'bug'))
    await live(x, 'bug')
    expect(x.m.entry('bug')?.launched?.mcp_allow).toEqual(['a', 'b'])
    ;(cfg.threads[1] as { session_opts: unknown }).session_opts = { cwd: d, mcp_allow: ['a'] }
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('bug')).toBe('stopping')
    await x.tick(WORKER_TIMING.busy_window_s)
    x.host('bug').exit(0)
    await x.tick()
    expect(x.m.state('bug')).toBe('starting')
    expect(x.m.entry('bug')?.launched?.mcp_allow).toEqual(['a'])
  })
})

describe('a running sub-thread whose start would now be refused (its parent archived): parked, not left running', () => {
  const SETTLE = WORKER_TIMING.launch_change_settle_s
  // a real parent folder for each test: a sub-thread's start checks its folder inside the parent's on disk
  let parent = ''
  const freshParent = () => {
    parent = realpathSync(mkdtempSync(join(tmpdir(), 'talos-orphan-')))
    dirs.push(parent)
  }
  const subThread = (refusal: string | null): WorkerThread => ({
    ...TRIP,
    cwd: join(parent, 'trip'),
    sub: { parentId: 'work', ownCwd: true, refusal, unreadable: {} },
    parentCwd: parent,
  })
  it('once it has stood for the settle time: parked after its turn, and its next start is refused with the reason', async () => {
    freshParent()
    const threads = [subThread(null)]
    const x = setup({ threads, saved: () => true })
    await live(x)
    threads[0] = subThread(
      'the parent thread is not there any more, so the sub-thread’s folder has nothing to be inside',
    )
    await x.tick()
    await x.tick(SETTLE - 2)
    expect(x.m.state('trip')).toBe('live')
    await x.tick(3)
    expect(x.m.state('trip')).toMatch(/^(stopping|parking)$/)
    expect(x.audit.some(([e, f]) => e === 'worker_sub_refused' && f?.thread === 'trip')).toBe(true)
    await x.tick()
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked') // never started again by the park itself
    await x.m.start('trip')
    expect(x.m.entry('trip')?.error?.detail).toContain('the parent thread is not there any more')
  })
  it('one that is put right before the settle time passes changes nothing', async () => {
    freshParent()
    const threads = [subThread(null)]
    const x = setup({ threads, saved: () => true })
    await live(x)
    threads[0] = subThread('the parent thread is not there any more')
    await x.tick()
    await x.tick(SETTLE - 5)
    threads[0] = subThread(null)
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('live')
    expect(x.audit.some(([e]) => e === 'worker_sub_refused')).toBe(false)
  })
})

describe('a running sub-thread that shares its parent’s folder, whose parent’s folder setting becomes unreadable', () => {
  const SETTLE = WORKER_TIMING.launch_change_settle_s
  const shared: WorkerThread = {
    ...TRIP,
    cwd: '/home/alex/work',
    parentCwd: null,
    sub: { parentId: 'work', ownCwd: false, shares: true, refusal: null, unreadable: {} },
  }
  // what the planner now reads: refused, and its folder would fall to the agent folder
  const refused: WorkerThread = {
    ...shared,
    cwd: '/home/alex/agent',
    sub: {
      parentId: 'work',
      ownCwd: false,
      refusal: "the parent thread's folder setting can't be read (42)",
      unreadable: {},
    },
  }
  it('is parked once the refusal has stood, never restarted as a folder move into the agent folder', async () => {
    const threads = [shared]
    const x = setup({ threads, saved: () => true })
    await live(x)
    threads[0] = refused
    await x.tick()
    await x.tick(SETTLE + 3)
    expect(x.m.state('trip')).toMatch(/^(stopping|parking)$/)
    await x.tick()
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked') // not 'starting': nothing launched in Main's folder
    expect(x.plans).toHaveLength(1) // only the first start was ever planned: nothing launched in Main's folder
    await x.m.start('trip')
    expect(x.m.entry('trip')?.error?.detail).toContain("folder setting can't be read")
  })
})

describe('a running sub-thread whose folder is no longer inside its parent’s (the parent moved): parked, then refused', () => {
  const SETTLE = WORKER_TIMING.launch_change_settle_s
  const world = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-fence-')))
    dirs.push(root)
    for (const d of ['p', 'p/bug', 'q', 'q/p']) mkdirSync(join(root, d))
    const sub = (parentCwd: string): WorkerThread => ({
      ...TRIP,
      cwd: join(root, 'p', 'bug'),
      parentCwd,
      sub: { parentId: 'work', ownCwd: true, refusal: null, unreadable: {} },
    })
    return { root, sub }
  }
  it('the parent moved and p/bug is now outside it: an existing folder named as itself is kept as its own (c24c01f8)', async () => {
    const w = world()
    const threads = [w.sub(join(w.root, 'p'))]
    const x = setup({ threads, saved: () => true })
    await live(x)
    threads[0] = w.sub(join(w.root, 'q')) // the parent moved: p/bug is not inside q, but it exists and is named as itself
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
    expect(x.audit.some(([e]) => e === 'worker_sub_refused')).toBe(false)
  })
  it('the folder fence parks it after the settle time, and its next start is refused by the fence', async () => {
    const w = world()
    const threads = [w.sub(join(w.root, 'p'))]
    const x = setup({ threads, saved: () => true })
    await live(x)
    // the parent moved, and the folder is written through `..` (never an own folder): p/bug is not inside q
    threads[0] = { ...w.sub(join(w.root, 'q')), cwd: `${w.root}/q/../p/bug` }
    await x.tick()
    await x.tick(SETTLE - 2)
    expect(x.m.state('trip')).toBe('live')
    await x.tick(3)
    expect(x.m.state('trip')).toMatch(/^(stopping|parking)$/)
    await x.tick()
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    await x.m.start('trip')
    expect(x.m.entry('trip')?.error?.detail).toStartWith('sub-thread folder:')
  })
  it('a parent folder that cannot be read for a while is no verdict: the running session is not stopped', async () => {
    const w = world()
    const threads = [w.sub(join(w.root, 'p'))]
    const x = setup({ threads, saved: () => true })
    await live(x)
    renameSync(join(w.root, 'p'), join(w.root, 'p-away')) // a rename, a mount gone for a moment
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
    renameSync(join(w.root, 'p-away'), join(w.root, 'p'))
  })
  it('with no record of its launch, the folder it really runs in is fenced too', async () => {
    const w = world()
    const threads = [w.sub(join(w.root, 'p'))]
    const x = setup({ threads, saved: () => true })
    await live(x)
    const r = (x.m as unknown as { workers: Map<string, { entry: { launched?: unknown } }> }).workers.get('trip')
    if (r) r.entry = { ...r.entry, launched: undefined } // an older build's entry: no launch change is ever seen
    // the parent moved to p/bug itself and the config names a folder inside it, but the session still runs in p/bug: the
    // parent's own folder, which no sub-thread may have (and so never an own folder)
    mkdirSync(join(w.root, 'p', 'bug', 'sub'))
    threads[0] = { ...w.sub(join(w.root, 'p', 'bug')), cwd: join(w.root, 'p', 'bug', 'sub') }
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toMatch(/^(stopping|parking)$/)
  })
  it('a parent moved to a folder no session may use parks it, as a start would refuse', async () => {
    const w = world()
    const threads = [w.sub(join(w.root, 'p'))]
    const x = setup({
      threads,
      saved: () => true,
      parentFolderProblem: (p) => (p === w.root ? 'it is the home folder itself' : null),
    })
    await live(x)
    threads[0] = w.sub(w.root) // still holds p/bug, but no session may use it
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toMatch(/^(stopping|parking)$/)
  })
  it('a parent that moves but still holds the folder changes nothing', async () => {
    const w = world()
    const threads = [w.sub(join(w.root, 'p'))]
    const x = setup({ threads, saved: () => true })
    await live(x)
    threads[0] = w.sub(w.root) // the parent is now the folder above: p/bug is still inside it
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
    expect(x.audit.some(([e]) => e === 'worker_sub_refused')).toBe(false)
  })
})
