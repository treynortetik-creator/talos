// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: a change to what a running session was started with, and the starts that are refused. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_TIMING, type WorkerPlan, type WorkerPostOutcome, type WorkerThread } from '@talos-app/protocol'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { writeWake } from '../../src/worker/files.ts'
import { live, setup, TRIP } from './harness.ts'
import { useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('a change to what a running session was started with (P3d4, part 2)', () => {
  const SETTLE = WORKER_TIMING.launch_change_settle_s
  type Internals = { workers: Map<string, { notes: { needsYou: string | null }; entry: { launched?: unknown } }> }
  const internal = (x: ReturnType<typeof setup>) => (x.m as unknown as Internals).workers.get('trip')
  const requested = (x: ReturnType<typeof setup>) =>
    x.audit.filter(([e, f]) => e === 'worker_park_requested' && f?.why === 'config').length
  /** A thread list the test edits in place: the manager reads it each tick. */
  const editable = (t: WorkerThread = TRIP) => {
    const threads: WorkerThread[] = [{ ...t }]
    const edit = (o: Partial<WorkerThread>) => {
      threads[0] = { ...(threads[0] as WorkerThread), ...o }
    }
    return { threads, edit }
  }

  it('each start records what it was started with in workers.json', async () => {
    const { threads } = editable({ ...TRIP, model: 'opus', effort: 'high', mcpAllow: ['notion'] })
    const x = setup({ threads })
    await live(x)
    expect(x.file()?.threads.trip?.launched).toEqual({
      cwd: TRIP.cwd,
      model: 'opus',
      effort: 'high',
      mcp_allow: ['notion'],
    })
  })
  it('a new model restarts it after the change has stood for launch_change_settle_s, resuming the same session', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id
    edit({ model: 'opus' })
    await x.tick()
    await x.tick(SETTLE - 2)
    expect(x.m.state('trip')).toBe('live')
    await x.tick(2)
    expect(x.m.state('trip')).toBe('stopping') // after its turn (it is quiet: parked on the next look)
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
    expect(x.m.entry('trip')?.launched?.model).toBe('opus')
    x.ready()
    for (let i = 0; i < SETTLE + 5; i++) await x.tick()
    expect(x.m.state('trip')).toBe('live') // the new launch is the settings: nothing more
    expect(requested(x)).toBe(1)
  })
  it('a new MCP list restarts it too: no list and an empty list differ', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    edit({ mcpAllow: [] })
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('stopping')
  })
  it('a change back before the settle passes restarts nothing', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    edit({ model: 'opus' })
    await x.tick()
    await x.tick(SETTLE - 5)
    edit({ model: 'inherit' })
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('live')
    expect(requested(x)).toBe(0)
  })
  it('a new folder starts a fresh conversation there, and the thread is told once it has started', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    edit({ cwd: '/home/alex/trip2' })
    await x.tick()
    await x.tick(SETTLE)
    await x.tick()
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    expect(x.m.entry('trip')?.previous_ids).toEqual([sid])
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(x.m.entry('trip')?.launched?.cwd).toBe('/home/alex/trip2')
    await x.tick()
    expect(x.posts.map(([, t]) => t).filter((t) => t.startsWith('Started a new conversation'))).toEqual([
      "Started a new conversation in this thread's new folder.",
    ])
  })
  it('an owner’s restart while a folder change waits keeps it fresh: the new folder never resumes the old conversation', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    x.host().output = x.wall() + 1000 // in its turn: the change waits
    edit({ cwd: '/home/alex/trip2' })
    await x.tick()
    await x.tick(SETTLE)
    await x.m.restart('trip') // the owner's restart lands on the waiting fresh one
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(x.m.entry('trip')?.previous_ids).toEqual([sid])
  })
  it('a session in its turn is not cut: it restarts once the turn ends, and a second change does not stack', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    x.host().output = x.wall() + 3600_000 // it prints on
    edit({ model: 'opus' })
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('stopping')
    await x.tick(60)
    expect(x.m.state('trip')).toBe('stopping')
    expect(x.host().signals).toEqual([])
    edit({ model: 'sonnet' }) // a second change while the restart is pending
    await x.tick()
    await x.tick(SETTLE)
    expect(requested(x)).toBe(1)
    x.host().output = 0 // the turn ends: busy for busy_window_s from the last output seen
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s)
    expect(x.m.state('trip')).toBe('parking')
    x.host().exit(0)
    await x.tick()
    expect(x.m.entry('trip')?.launched?.model).toBe('sonnet') // the start takes the settings as they are then
  })
  it('a session stuck at a prompt restarts at once (its turn never ends)', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    x.host().output = x.wall() + 3600_000
    x.host().screen = parseCapture(
      readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318/bash-permission.txt'), 'utf8'),
    )
    for (let i = 0; i < WORKER_TIMING.dialog_settle_s + 2; i++) await x.tick()
    expect(internal(x)?.notes.needsYou).not.toBeNull()
    edit({ model: 'opus' })
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('parking')
    expect(x.host().signals).toContain('SIGTERM')
  })
  it('a session that is not running just takes the new settings at its next start', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    edit({ model: 'opus' })
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('parked') // nothing is started for it
    await x.m.start('trip')
    expect(x.m.entry('trip')?.launched?.model).toBe('opus')
  })
  const startedNew = (x: ReturnType<typeof setup>) =>
    x.posts.map(([, t]) => t).filter((t) => t.startsWith('Started a new conversation'))
  it('a folder changed while the session was parked: the next start is fresh there, never a resume of the old one', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    edit({ cwd: '/home/alex/trip2' })
    await x.m.start('trip')
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(x.plans.at(-1)?.sessionId).not.toBe(sid)
    expect(x.m.entry('trip')?.previous_ids).toEqual([sid])
    await x.tick()
    expect(startedNew(x)).toEqual(["Started a new conversation in this thread's new folder."])
  })
  it('a folder changed and changed back before the park ends resumes the same conversation, and says nothing', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    x.host().output = x.wall() + 3600_000 // in its turn: the restart waits
    edit({ cwd: '/home/alex/trip2' })
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('stopping')
    edit({ cwd: TRIP.cwd }) // back
    x.host().output = 0
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s)
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
    await x.tick()
    expect(startedNew(x)).toEqual([])
  })
  it('a folder that cannot be resolved for a moment restarts nothing', async () => {
    const { threads } = editable()
    let up = true
    const x = setup({ threads, saved: () => true, realFolder: (c) => (up ? c : null) })
    await live(x)
    up = false
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
    expect(requested(x)).toBe(0)
  })
  it('a fresh start the plan refuses keeps the conversation for the next try', async () => {
    const { threads } = editable()
    let refuse = false
    const x = setup({
      threads,
      saved: () => true,
      plan: () =>
        (refuse ? { refused: { code: 'start_failed', detail: 'no folder' } } : undefined) as unknown as WorkerPlan,
    })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    refuse = true
    await x.m.restart('trip', { fresh: true })
    expect(x.m.state('trip')).toBe('failed')
    expect(x.m.entry('trip')?.session_id).toBe(sid)
    expect(x.m.entry('trip')?.previous_ids).toEqual([])
    refuse = false
    await x.m.start('trip')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
  })
  it('session options that cannot be read restart nothing for their folder or model, but a narrowed MCP list does', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    edit({ cwd: '/home/alex/agent', model: 'inherit', effort: null, optsUnread: ['session_opts'] })
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
    edit({ mcpAllow: [] })
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('stopping')
  })
  it('session options that cannot be read never resume in, or start fresh in, the default folder: the start fails', async () => {
    const { threads, edit } = editable({ ...TRIP, mcpAllow: ['notion'] })
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    const n = x.plans.length
    edit({ cwd: '/home/alex/agent', optsUnread: ['session_opts'], mcpAllow: [] }) // the narrowing still restarts it
    await x.tick()
    await x.tick(SETTLE)
    expect(x.m.state('trip')).toBe('stopping')
    await x.tick(WORKER_TIMING.busy_window_s)
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('failed')
    expect(x.plans.length).toBe(n) // nothing launched in the agent folder
    expect(x.m.entry('trip')?.session_id).toBe(sid)
    expect(x.m.entry('trip')?.previous_ids).toEqual([])
  })
  it('a folder typo in a hand edit restarts nothing; the next start fails naming the field and keeps the conversation', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    edit({ cwd: '/home/alex/agent', optsUnread: ['cwd'] }) // cwd: "~/trip" reads as the agent folder
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    const n = x.plans.length
    await x.m.start('trip')
    expect(x.m.state('trip')).toBe('failed')
    expect(x.plans.length).toBe(n)
    expect(x.m.entry('trip')?.error?.detail).toContain('session_opts.cwd')
    expect(x.m.entry('trip')?.session_id).toBe(sid)
    edit({ cwd: TRIP.cwd, optsUnread: undefined }) // fixed: it resumes
    await x.m.start('trip')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
  })
  it('a thread with no conversation yet and a folder that cannot be read never starts in the agent folder', async () => {
    const x = setup({ threads: [{ ...TRIP, cwd: '/home/alex/agent', optsUnread: ['cwd'] }] })
    await x.tick() // the thread list and the login environment are read
    await x.tick()
    await x.m.start('trip')
    expect(x.m.state('trip')).toBe('failed')
    expect(x.plans).toEqual([])
    expect(x.m.entry('trip')?.error?.detail).toContain('session_opts.cwd')
  })
  it('a model typo is the default model, and restarts nothing', async () => {
    const { threads, edit } = editable({ ...TRIP, model: 'opus' })
    const x = setup({ threads, saved: () => true })
    await live(x)
    edit({ model: 'inherit', optsUnread: ['model'] })
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
    expect(requested(x)).toBe(0)
  })
  it('an entry with no record of its launch (an older build) still resumes only in the folder it last launched in', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    const w = internal(x)
    if (w) w.entry = { ...w.entry, launched: undefined }
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    edit({ cwd: '/home/alex/trip2' })
    await x.m.start('trip')
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(x.m.entry('trip')?.previous_ids).toEqual([sid])
    await x.tick()
    expect(startedNew(x)).toEqual(["Started a new conversation in this thread's new folder."])
  })
  const T = (id: string, cwd = `/home/alex/${id}`): WorkerThread => ({ ...TRIP, id, cwd })
  it('a start held by the cap after a folder change, the folder changed back while held: it resumes the conversation', async () => {
    const threads = [T('a'), T('c')]
    const x = setup({ threads, saved: () => true, maxLive: () => 1 })
    await live(x, 'c')
    const sid = x.m.entry('c')?.session_id as string
    await x.m.park('c')
    x.host('c').exit(0)
    await x.tick()
    await live(x, 'a')
    x.host('a').output = x.wall() + 3600_000 // every slot busy: c's start is held
    threads[1] = T('c', '/home/alex/c2')
    await x.m.start('c')
    expect(x.m.state('c')).toBe('parked')
    threads[1] = T('c') // back
    await x.tick()
    await x.m.park('a')
    x.host('a').exit(0)
    await x.tick()
    await x.tick()
    expect(x.m.state('c')).toBe('starting')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
    expect(x.m.entry('c')?.previous_ids).toEqual([])
  })
  it('an owner’s fresh restart held by the cap stays fresh when a pointer asks for the same start', async () => {
    const x = setup({ threads: [T('a'), T('c')], saved: () => true, maxLive: () => 1 })
    await live(x, 'c')
    const sid = x.m.entry('c')?.session_id as string
    await x.m.park('c')
    x.host('c').exit(0)
    await x.tick()
    await live(x, 'a')
    x.host('a').output = x.wall() + 3600_000
    await x.m.restart('c', { fresh: true })
    writeWake(x.home, {
      v: 1,
      thread_id: 'c',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    await x.m.park('a')
    x.host('a').exit(0)
    await x.tick()
    await x.tick()
    expect(x.m.state('c')).toBe('starting')
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(x.m.entry('c')?.previous_ids).toEqual([sid])
  })
  it('an entry with no record of its launch (an older build) is left alone until its next start', async () => {
    const { threads, edit } = editable()
    const x = setup({ threads, saved: () => true })
    await live(x)
    const w = internal(x)
    if (w) w.entry = { ...w.entry, launched: undefined }
    edit({ model: 'opus' })
    await x.tick()
    await x.tick(SETTLE + 1)
    expect(x.m.state('trip')).toBe('live')
  })
})

describe('a start refused while Main’s own --settings cannot be read', () => {
  const said = (x: ReturnType<typeof setup>) => x.posts.map(([, t]) => t).filter((t) => t.includes("Main's --settings"))
  it('tells the thread once per episode, naming the file and the fix; a start that runs ends the episode', async () => {
    let unreadable = true
    const x = setup({
      plan: () =>
        (unreadable
          ? {
              refused: {
                code: 'start_failed',
                detail: 'no',
                mainSettingsUnreadable: '/home/alex/own.json',
              },
            }
          : undefined) as unknown as WorkerPlan,
    })
    await x.tick()
    await x.tick()
    await x.m.start('trip')
    await x.m.start('trip')
    await x.tick()
    expect(x.m.state('trip')).toBe('failed')
    expect(said(x)).toEqual([
      "Main's --settings file /home/alex/own.json can't be read, so this thread's session can't start with limits that match Main's; fix or remove it, then run `talos-app supervise restart-thread trip`.",
    ])
    unreadable = false
    await x.m.start('trip')
    expect(x.m.state('trip')).toBe('starting')
  })
})

describe('a start that is going to be refused takes no slot (Main’s own --settings cannot be read)', () => {
  const T = (id: string): WorkerThread => ({ ...TRIP, id, cwd: `/home/alex/${id}` })
  const blocked = { code: 'start_failed' as const, detail: 'no', mainSettingsUnreadable: '/home/alex/own.json' }
  it('with every slot taken, the quiet session is not parked for it; the thread is told once', async () => {
    let refuse = false
    const x = setup({ threads: [T('a'), T('c')], maxLive: () => 1, preflight: () => (refuse ? blocked : null) })
    await live(x, 'a')
    refuse = true
    await x.m.start('c')
    await x.m.start('c')
    await x.tick()
    expect(x.m.state('a')).toBe('live') // never parked to make room for a start that cannot run
    expect(x.m.state('c')).toBe('failed')
    expect(x.posts.filter(([, t]) => t.includes("Main's --settings"))).toHaveLength(1)
  })
  it('a line whose post failed is tried again on a later tick, and still posted once', async () => {
    let outcome: WorkerPostOutcome = 'failed'
    const x = setup({ preflight: () => blocked, postOutcome: () => outcome })
    await x.tick()
    await x.tick()
    await x.m.start('trip')
    await x.tick()
    expect(x.posts).toEqual([])
    outcome = 'sent'
    for (let i = 0; i < WORKER_TIMING.notice_retry_s + 2; i++) await x.tick()
    expect(x.posts.filter(([, t]) => t.includes("Main's --settings"))).toHaveLength(1)
  })
})

describe('a start whose permission hook cannot run takes no slot, and the thread is told', () => {
  const T = (id: string): WorkerThread => ({ ...TRIP, id, cwd: `/home/alex/${id}` })
  const why = 'the permission hook /opt/talos/kit/hooks/permission-relay.py is missing or cannot be read'
  it('with every slot taken, the quiet session is not parked for it; one line, with the reason; preflight sees the login env', async () => {
    let refuse = false
    const envs: Record<string, string>[] = []
    const x = setup({
      threads: [T('a'), T('c')],
      maxLive: () => 1,
      preflight: (_id, env) => {
        envs.push(env)
        return refuse ? { code: 'start_failed' as const, detail: why, hookMissing: why } : null
      },
    })
    await live(x, 'a')
    refuse = true
    await x.m.start('c')
    await x.m.start('c')
    await x.tick()
    expect(x.m.state('a')).toBe('live')
    expect(x.m.state('c')).toBe('failed')
    const told = x.posts.filter(([, t]) => t.includes('never reach your phone'))
    expect(told).toHaveLength(1)
    expect(told[0]?.[1]).toContain(why)
    expect(envs.every((e) => typeof e.PATH === 'string')).toBe(true)
  })
})

describe('a start refused under a restricted Main', () => {
  it('the thread is told once, with the way out', async () => {
    const x = setup({
      preflight: () => ({
        code: 'start_failed',
        detail: 'restricted',
        mainRestricted: 'restricted mode (--restricted or CLAUDE_CODE_RESTRICTED)',
      }),
    })
    await x.tick()
    await x.tick()
    await x.m.start('trip')
    await x.m.start('trip')
    await x.tick()
    expect(x.m.state('trip')).toBe('failed')
    const said = x.posts.map(([, t]) => t).filter((t) => t.includes('restricted mode'))
    expect(said).toEqual([
      "Main runs in restricted mode (--restricted or CLAUDE_CODE_RESTRICTED), which this thread's session can't be held to, so it doesn't start; fix that and restart Main, then run `talos-app supervise restart-thread trip`.",
    ])
  })
})

describe('Main becomes narrowed while a thread session runs (the Mac’s R1-2)', () => {
  it('the running session is parked after its turn, and not restarted; nothing happens while Main is not narrowed', async () => {
    let narrowed: string | null = null
    const x = setup({ saved: () => true, mainNarrowed: () => narrowed })
    await live(x)
    await x.tick(5)
    expect(x.m.state('trip')).toBe('live')
    narrowed = 'safe mode (--safe-mode or CLAUDE_CODE_SAFE_MODE)'
    await x.tick()
    expect(x.m.state('trip')).toMatch(/^(stopping|parking)$/)
    expect(x.audit.some(([e, f]) => e === 'worker_park_requested' && f?.why === 'main_narrowed')).toBe(true)
    await x.tick()
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
  })
})
