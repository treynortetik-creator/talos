// A session whose child runs a background task is not idle-parked while it runs (issue 1660, src/sdk-thread/background-tasks.ts): the
// idle park would end the child's process group and the task with it. The park comes again from the moment the last task ends, and never
// later than the ceiling after the hold began. A cap, an owner park, a Stop and a crash end the child as they always did.
// Real runner as the supervisor builds it (wiring.ts), the fake SDK query and a clock moved by hand: a long jump is `set` then `advance(0)`.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { BACKGROUND_TASK_CEILING_MS, noteBackgroundTasks } from '../../src/sdk-thread/background-tasks.ts'
import type { SdkMessage, SdkQueryFn } from '../../src/sdk-thread/port.ts'
import type { Rec } from '../../src/sdk-thread/rec.ts'
import { idleVictim } from '../../src/sdk-thread/runner-util.ts'
import * as nap from '../../src/sdk-thread/sleep-compact.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { workerConfigReaders } from '../../src/supervisor/worker-config.ts'
import { dedicatedThreads } from '../../src/supervisor/workers-wiring.ts'
import { writeRest } from '../../src/worker/files.ts'
import type { WorkerThread } from '../../src/worker-lifecycle/worker-types.ts'
import { rig as plain, SID, type Start, THREAD } from './rig.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const MIN = 60_000
const SDK = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const, idleParkMin: 30 }
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

async function rig(threads: () => WorkerThread[] | null = () => [SDK]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-bgtasks-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  const w = createSdkRunner({
    home,
    threads,
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
    sealOk: () => true,
    sessionSaved: () => true,
    newSessionId: () => SESSION,
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => undefined,
    post: async () => 'sent',
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  await w.runner.restore()
  await w.runner.notify('trip') // the session starts and its turn begins
  await flush()
  const say = async (m: Record<string, unknown>) => {
    sdk.last().say({ session_id: SESSION, ...m } as never)
    await flush()
  }
  /** The SDK's full list of live tasks. */
  const level = (...ids: string[]) =>
    say({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash', description: 'sleep 3600' })),
    })
  const pass = async (ms: number) => {
    clock.set(clock.now() + ms)
    clock.advance(0)
    await flush()
  }
  /** The turn ends and the session is idle. */
  const idle = async () => {
    sdk.last().finishTurn()
    await flush()
    expect(w.runner.stateOf('trip')).toBe('idle')
  }
  const state = () => w.runner.stateOf('trip')
  return { home, clock, sdk, w, say, level, pass, idle, state }
}

describe('a live background task keeps the session from the idle park', () => {
  it('a list that names a task: no park at 30 minutes, and the park comes 30 minutes after the list is empty', async () => {
    const x = await rig()
    await x.level('t1') // a command moved to the background, or one Claude started there
    await x.idle()
    await x.pass(30 * MIN)
    expect(x.state()).toBe('idle')
    await x.pass(3 * 60 * MIN)
    expect(x.state()).toBe('idle')
    expect(x.sdk.last().closed).toBe(false)
    await x.level() // the task ended
    await x.pass(30 * MIN - 1)
    expect(x.state()).toBe('idle')
    await x.pass(1)
    expect(x.state()).toBe('parked')
  })

  it('asked to park for memory, it parks only once no task runs and none is still to be reported', async () => {
    const x = await rig()
    const asked = async () => {
      writeRest(x.home, 'trip', x.clock.now())
      await x.w.tick()
      return x.state()
    }
    expect(await asked()).toBe('running')
    await x.level('t1')
    await x.idle()
    expect(await asked()).toBe('idle')
    await x.level()
    expect(await asked()).toBe('idle')
    await x.pass(MIN)
    expect(await asked()).toBe('parked')
  })

  it('a task whose end never comes parks at the ceiling after the hold began (the first idle fire that found it)', async () => {
    const x = await rig()
    await x.level('t1')
    await x.idle()
    await x.pass(30 * MIN) // the hold begins here
    await x.pass(BACKGROUND_TASK_CEILING_MS - 1)
    expect(x.state()).toBe('idle')
    await x.pass(1)
    expect(x.state()).toBe('parked')
  })
})

describe('the live cap parks a session that holds a background task last', () => {
  const idleRec = (id: string, idleSince: string, crons = false): Rec =>
    ({
      id,
      gen: 1,
      state: 'idle',
      hasCrons: crons,
      entry: { last_active_at: idleSince },
      asks: { noting: (note: () => boolean) => note() },
    }) as unknown as Rec
  const hold = (rec: Rec) =>
    noteBackgroundTasks(rec, {
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'build' }],
    } as SdkMessage)
  const T = (n: number) => new Date(Date.UTC(2026, 11, 1, 10, n)).toISOString()

  it('two held sessions keep the old order between them: no cron job first, then the longest idle', () => {
    const x = idleRec('x', T(5))
    const y = idleRec('y', T(1))
    const z = idleRec('z', T(0), true)
    for (const r of [x, y, z]) hold(r)
    expect(idleVictim([z, x, y])?.id).toBe('y')
    expect(idleVictim([z, x])?.id).toBe('x')
  })
})
describe('a long thread is compacted on its way to sleep (sleep-compact.ts)', () => {
  const no = { ownWindow: false, off: false, planNearlyUsed: false, working: false, messageWaits: false, open: false }
  const yes: nap.SleepFacts = { ...no, tokens: nap.SLEEP_COMPACT_MIN_TOKENS, hourCache: true, age: 30 * MIN }
  it('the size it starts at is 150,000 tokens', () => expect(nap.SLEEP_COMPACT_MIN_TOKENS).toBe(150_000))
  it.each<[Partial<nap.SleepFacts>, string | null]>([
    [{}, null],
    [{ ownWindow: true }, 'own_window'],
    [{ off: true }, 'turned_off'],
    [{ tokens: undefined }, 'nothing_new'],
    [{ tokens: nap.SLEEP_COMPACT_MIN_TOKENS - 1 }, 'small'],
    [{ hourCache: false }, 'cache_gone'],
    [{ age: nap.SLEEP_COMPACT_CACHE_MS }, 'cache_gone'],
    [{ planNearlyUsed: true }, 'plan_limit'],
    [{ working: true }, 'working'],
    [{ messageWaits: true }, 'message'],
    [{ open: true }, 'open'],
  ])('%j: %s', (over, why) => expect(nap.whyNotCompact({ ...yes, ...over })).toBe(why))
  it('it is switched off by any one switch, in the environment or in any settings file; a general limit alone is not off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nap-'))
    dirs.push(dir)
    const user = join(dir, 'user')
    for (const sub of [user, join(dir, '.claude')]) mkdirSync(sub)
    const off = (env = {}, more = {}) =>
      nap.switchedOff({ env: { CLAUDE_CONFIG_DIR: user, ...env }, cwd: dir, ...more })
    const inFile = (path: string, text: string) => {
      writeFileSync(join(dir, path), text)
      const said = off()
      rmSync(join(dir, path))
      return said
    }
    const files = ['user/settings.json', '.claude/settings.json', '.claude/settings.local.json']
    const switches = [
      '{"idleCompaction":false}',
      '{"autoCompactEnabled":false}',
      '{"env":{"DISABLE_AUTO_COMPACT":"1"}}',
      '{"env":{"DISABLE_COMPACT":"1"}}',
    ]
    for (const name of ['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']) expect(off({ [name]: '1' })).toBe(true)
    for (const text of switches) {
      for (const path of files) expect([path, text, inFile(path, text)]).toEqual([path, text, true])
      writeFileSync(join(dir, 'managed.json'), text)
      for (const flag of [text, 'managed.json']) expect(off({}, { args: { 'managed-settings': flag } })).toBe(true)
      expect(off({}, { given: text })).toBe(true)
    }
    const limit = '{"autoCompactWindow":100000,"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"100000"}}'
    for (const path of files) {
      for (const text of [limit, '{}', '', ' \n']) expect([path, text, inFile(path, text)]).toEqual([path, text, false])
      expect(inFile(path, '{')).toBe(true) // what it says cannot be told
    }
  })
  it('Main is not a thread with a session of its own, whatever config.json asks, so it is never compacted', () => {
    const main = { id: 'general', kind: 'topic', session: 'dedicated', runtime: 'sdk' }
    const config = { default_thread: 'general', dedicated: { enabled: true }, threads: [main] }
    expect(dedicatedThreads(config, '/nonexistent/nap')).toEqual([])
  })
  const empty = '/nonexistent/nap' // no folder, and not under /home, which the Mac's automounter is slow to answer for
  const limit = { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' }, settings: '{"autoCompactWindow":100000}' }
  it.each([
    ['a general limit', limit, {}, true],
    ['its own compact_window', {}, { compactWindow: 400_000 }, false],
    ['--autocompact at its start', { args: ['--autocompact', '500k'] }, {}, false],
    ['compacting switched off', { env: { DISABLE_COMPACT: '1' } }, {}, false],
  ] as const)('a thread with %s: compacted at sleep?', async (_, start, own, compacted) => {
    const { env = {}, ...more } = start as Start
    const r = plain({}, () => ({ ...THREAD, cwd: empty, ...own }), { ...more, env: { HOME: empty, ...env } })
    await r.toSleep()
    expect(r.sent().at(-1)?.message.content === nap.SLEEP_COMPACT_LINE).toBe(compacted)
  })
  it.each(['a thread', 'a sub-thread'])(
    '%s whose compact_window or options cannot be read is not compacted',
    async (kind) => {
      const compacted = async (before: unknown, later: unknown) => {
        let session_opts = before
        const under = kind === 'a thread' ? {} : { parent_id: 'lead' }
        const read = () => {
          const trip = { id: 'trip', kind: 'topic', session: 'dedicated', runtime: 'sdk', session_opts, ...under }
          const threads = [{ id: 'lead', kind: 'topic' }, trip]
          const all = dedicatedThreads({ default_thread: 'general', dedicated: { enabled: true }, threads }, empty)
          return all?.find((t) => t.id === 'trip') as typeof THREAD
        }
        const r = plain({}, read, { env: { HOME: empty } })
        await r.wake()
        await r.reply()
        session_opts = later
        await r.sleep()
        return r.sent().at(-1)?.message.content === nap.SLEEP_COMPACT_LINE
      }
      expect(await compacted({}, {})).toBe(true)
      for (const bad of ['x', { compact_window: '400k' }, { compact_window: 90_000 }]) {
        expect(await compacted({}, bad)).toBe(false) // it went bad while the thread was awake
        if (bad !== 'x') expect(await compacted(bad, bad)).toBe(false) // already so at the start, as after a restart
      }
    },
  )
  it('with config.json broken while the thread is awake it is not compacted; readable again, it is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nap-config-'))
    dirs.push(dir)
    const write = (text: string) => writeFileSync(join(dir, 'config.json'), text)
    const trip = { id: 'trip', kind: 'topic', session: 'dedicated', runtime: 'sdk' }
    const good = JSON.stringify({ default_thread: 'general', dedicated: { enabled: true }, threads: [trip] })
    write(good)
    const main = () => ({ agentDir: empty, args: [] }) as never
    const x = await rig(
      workerConfigReaders(
        dir,
        dir,
        main,
        () => {},
        () => ({}),
      ).threads,
    )
    // no card, wake or job: with no database at all the thread counts as having one
    new Database(join(x.home, 'history.sqlite')).run('CREATE TABLE cards (id, thread_id, state)')
    const compacted = async () => {
      const usage = { input_tokens: 200_000, cache_creation: { ephemeral_1h_input_tokens: 500 } }
      await x.say({ type: 'assistant', message: { content: [], usage } })
      await x.idle()
      await x.pass(30 * MIN)
      const last = x.sdk.last().inputs.at(-1) as { message: { content: string } }
      return last.message.content === nap.SLEEP_COMPACT_LINE
    }
    write(good.replace('"sdk"', '"sdk","session_opts":{"compact_window":400000}').slice(0, -1)) // a new limit, one brace short
    expect(await compacted()).toBe(false)
    write(good)
    await x.w.runner.notify('trip')
    await flush()
    await x.pass(0) // the new session's start
    expect(await compacted()).toBe(true)
  })
  it('at the park it compacts in silence, and a message that comes meanwhile is taken by a new session', async () => {
    const r = plain({}, () => ({ ...THREAD, cwd: empty }), { env: { HOME: empty } })
    await r.toSleep()
    expect(r.sent().at(-1)?.message.content).toBe(nap.SLEEP_COMPACT_LINE)
    expect(r.state()).toBe('idle') // no turn: the app shows nothing
    await r.wake()
    expect([r.sdk.children.length, r.pointers().length]).toEqual([2, 2])
    await r.reply()
    const said = [r.posts.length, r.traced.length] // the fake child never read its inbox: that turn's own line
    await r.sleep()
    await r.finish() // the compaction's result
    expect(r.state()).toBe('parked')
    expect([r.posts.length, r.traced.length]).toEqual(said) // nothing in the chat, nothing in the trace
    await r.toSleep()
    await r.crash() // a crash while compacting is not counted
    expect(r.store.map.get('trip')?.entry.restarts).toEqual([])
    await r.toSleep()
    await r.taskCameAndWent() // a task's frames do not stretch the limit
    await r.sleep(nap.SLEEP_COMPACT_WAIT_MS)
    expect(r.state()).toBe('parked')
    await r.wake() // after a compaction that hung, the next message goes on with the same conversation
    expect(r.sdk.last().options.resume).toBe(SID(1))
  })
  it('a warmed session goes back to sleep with nothing sent, though the session before it was long', async () => {
    const r = plain({}, () => ({ ...THREAD, cwd: empty }), { env: { HOME: empty } })
    await r.wake()
    await r.reply() // long, its cache still held
    await r.runner.park('trip', 'owner')
    await r.runner.warm('trip')
    await r.sleep(5 * MIN)
    expect([r.sdk.children.length, r.sent(), r.state()]).toEqual([2, [], 'parked'])
  })
  it('typing and then a message while it compacts: no session for the typing, the message is delivered once', async () => {
    const r = plain({}, () => ({ ...THREAD, cwd: empty }), { env: { HOME: empty } })
    await r.toSleep()
    await r.runner.warm('trip')
    expect([r.sdk.children.length, r.sent().at(-1)?.message.content]).toEqual([1, nap.SLEEP_COMPACT_LINE])
    await r.wake()
    await r.runner.warm('trip')
    await r.sleep(0)
    expect([r.sdk.children.length, r.pointers().length, r.state()]).toEqual([2, 2, 'running'])
  })
})

// The owner's fault of 2026-12-24: an update restarted the helper under a thread between two turns, and its night's work stood still.
it('an update that ends background work under a quiet thread wakes it once and names the work; a parked thread stays parked', async () => {
  for (const parked of [false, true]) {
    const x = plain()
    await x.wake()
    const tasks = [{ task_id: 't1', task_type: 'local_bash', description: 'sort the photos' }]
    x.sdk.last().say({ type: 'system', subtype: 'background_tasks_changed', tasks } as never)
    await x.finish()
    expect(x.store.map.get(THREAD.id)?.background).toEqual(['sort the photos']) // what the Mac's updater waits for
    if (parked) await x.runner.park(THREAD.id, 'owner')
    x.runner.detach()
    for (const again of [false, true]) {
      const next = plain()
      for (const [id, saved] of x.store.map) next.store.map.set(id, structuredClone(saved))
      await next.runner.restore()
      await flush()
      const said = next.sent().map((m) => m.message.content)
      expect(said).toEqual(parked || again ? [] : [expect.stringMatching(/"sort the photos"\. Start none of it again/)])
      if (!parked && !again) await next.finish()
      next.runner.detach()
      x.store.map.clear()
      for (const [id, saved] of next.store.map) x.store.map.set(id, saved)
    }
  }
})

it('a helper that keeps dying wakes a thread for its lost work once an hour, and never one the owner asked to park', async () => {
  const work = (x: ReturnType<typeof plain>) => {
    const tasks = [{ task_id: 't1', task_type: 'local_bash', description: 'sort the photos' }]
    x.sdk.last().say({ type: 'system', subtype: 'background_tasks_changed', tasks } as never)
  }
  const restarted = async (x: ReturnType<typeof plain>) => {
    x.runner.detach()
    const next = plain()
    for (const [id, saved] of x.store.map) next.store.map.set(id, structuredClone(saved))
    await next.runner.restore()
    await flush()
    return next
  }
  let x = plain()
  await x.wake()
  work(x)
  await x.finish()
  let wakes = 0
  for (let i = 0; i < 5; i++) {
    x = await restarted(x)
    wakes += x.sent().length
    if (x.state() === 'running') {
      work(x)
      await x.finish() // between two turns: a cut one is the owner's to decide
    }
  }
  expect([wakes, x.state(), x.runner.owedIds()]).toEqual([1, 'parked', []])
  await x.sleep(60 * MIN)
  expect(x.sent().map((m) => m.message.content)).toEqual([expect.stringContaining('"sort the photos"')]) // late, not lost

  const y = plain()
  await y.wake()
  work(y)
  y.sdk
    .last()
    .say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u', name: 'Bash', input: {} }] } } as never)
  await flush()
  await y.runner.park(THREAD.id, 'owner') // waits for the turn's end
  expect((await restarted(y)).sent()).toEqual([])
})

it('a cut turn with background work: a newer message starts none of it again, the owner’s Go on may', async () => {
  for (const goOn of [false, true]) {
    const x = plain()
    await x.wake()
    const tasks = [{ task_id: 't1', task_type: 'local_bash', description: 'sort the photos' }]
    x.sdk.last().say({ type: 'system', subtype: 'background_tasks_changed', tasks } as never)
    const content = [{ type: 'tool_use', id: 'u', name: 'Bash', input: {} }]
    x.sdk.last().say({ type: 'assistant', message: { content } } as never)
    await flush()
    x.runner.detach()
    const next = plain({}, () => THREAD, {}, { goneOn: () => goOn })
    for (const [id, saved] of x.store.map) next.store.map.set(id, structuredClone(saved))
    await next.runner.restore()
    await next.wake()
    const said = next.sent().map((m) => /Resume or start again|Start none of it again/.exec(m.message.content)?.[0])
    expect(said).toEqual([goOn ? 'Resume or start again' : 'Start none of it again'])
  }
})
