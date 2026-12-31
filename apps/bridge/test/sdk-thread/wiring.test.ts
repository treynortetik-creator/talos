// The runner as the supervise command builds it (src/sdk-thread/wiring.ts): it takes the hub's wake and control files for the sdk threads
// (the pane engine's reader skips those threads), keeps its own file and the trace, and leaves a thread that is not sdk alone.
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { newUlid, WorkerEntry, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery, startCanUseTool } from '@talos-app/testkit'
import type { Notification } from '../../src/notify.ts'
import { CANCELLED_MESSAGE } from '../../src/sdk-thread/can-use-tool.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { fileSdkStore, readRewindResult } from '../../src/sdk-thread/store.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { SUPERVISOR_FILES, takeLock } from '../../src/supervisor/lock.ts'
import { gatedWake } from '../../src/supervisor/wake-watch.ts'
import { sdkWorkersPath, writeControl, writeWake } from '../../src/worker/files.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { testTempDir } from '../temp-dirs.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

function rig(
  threads: () => WorkerThread[],
  loginEnv: () => Record<string, string> | null = () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
  connect?: () => Socket,
) {
  const home = realpathSync(testTempDir('sdk-wiring-'))
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  let sequence = 0
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const w = createSdkRunner({
    home,
    sealOk: () => true,
    threads,
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    post: async () => 'sent',
    loginEnv,
    sessionSaved: () => true,
    newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: (e, f) => void audits.push([e, f]),
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
    ...(connect ? { hubSock: '/nohome/hub.sock', ownerCard: { connect, clock } } : {}),
  })
  const wake = (thread: string) =>
    writeWake(home, {
      v: 1,
      thread_id: thread,
      message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
      at: clock.iso(),
      reason: 'message',
      action: 'pointer',
    })
  const control = (thread: string, action: 'park' | 'restart' | 'fresh' | 'resume') =>
    writeControl(home, { v: 1, thread_id: thread, message_ids: [], at: clock.iso(), reason: 'control', action })
  return { home, clock, sdk, audits, w, wake, control }
}

describe('the runner beside the lifecycle', () => {
  it('a planned stop while a card waits: the hub that goes first is no answer, even a second before the stop, and the file says what it waited for', async () => {
    const hub = new Socket()
    const x = rig(
      () => [SDK],
      undefined,
      () => hub,
    )
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    const ask = x.sdk.last().canUseTool
    if (!ask) throw new Error('no canUseTool')
    const call = startCanUseTool(ask, 'Bash', { command: 'make' }, { toolUseID: 't1' })
    hub.emit('close') // the Mac's shutdown ends the hub first; the stop begins a second later
    x.clock.advance(1000)
    const stop = x.w.stop()
    await flush()
    await stop
    x.clock.advance(10_000) // the grace runs out after the stop: the ask is declined by nobody
    await flush()
    expect(await call.answer).toMatchObject({ message: CANCELLED_MESSAGE }) // the child going, not "no answer"
    expect(fileSdkStore(x.home).load().trip?.turn?.waits).toBe('ok_command')
  })

  it('a wake the watch refuses stays in its file and the next pass delivers it once', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    const lock = join(x.home, SUPERVISOR_FILES.lock)
    let [stopping, standing, ran] = [false, false, 0]
    const onWake = gatedWake(
      { home: x.home, stopping: () => stopping, pollControl: async () => !standing, audit: () => {} },
      () => void ran++,
    )
    const asked = async () => {
      onWake()
      await flush()
      return ran
    }
    x.wake('trip')
    expect(await asked()).toBe(0) // no lock
    writeFileSync(lock, JSON.stringify({ pid: process.pid + 1, start: 'another' }))
    expect(await asked()).toBe(0)
    rmSync(lock)
    expect(takeLock(x.home)).toBe(true)
    standing = true
    expect(await asked()).toBe(0)
    standing = false
    onWake()
    stopping = true // told to quit while the control was being looked at
    await flush()
    expect([ran, await asked()]).toEqual([0, 0])
    stopping = false
    expect(await asked()).toBe(1)
    expect(existsSync(join(x.home, 'workers', 'trip', 'wake'))).toBe(true)
    await x.w.tick() // the timer's pass, or the next supervisor's
    await x.w.tick()
    await flush()
    expect(x.sdk.children.flatMap((c) => c.inputs)).toHaveLength(1)
  })
})

it('refuses Fresh when work started after the request was written', async () => {
  const x = rig(() => [SDK])
  x.control('trip', 'fresh')
  await x.w.runner.notify('trip')
  await x.w.tick()
  expect(x.audits.some(([event, f]) => event === 'wake_refused' && f?.why === 'busy')).toBe(true)
  expect(x.sdk.children).toHaveLength(1)
  expect(x.sdk.last().closed).toBe(false)
})

it('forks the native conversation at the selected owner message and keeps the source history', async () => {
  let configDir = ''
  const x = rig(
    () => [SDK],
    () => ({ PATH: '/usr/bin', HOME: '/nohome/alex', CLAUDE_CONFIG_DIR: configDir }),
  )
  configDir = join(x.home, 'claude')
  await x.w.runner.notify('trip')
  const sessionId = x.sdk.last().sessionId
  x.sdk.last().finishTurn()
  await flush()

  const cwd = SDK.cwd
  const project = join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
  const chosen = `m_${newUlid()}`
  const file = join(project, `${sessionId}.jsonl`)
  const metadata = (message_id: string) => ({ meta: { thread_id: 'trip', message_id } })
  const content = [
    ['user', 'Read your Talos inbox.'],
    ['assistant', [{ type: 'tool_use', id: 'call', name: 'mcp__talos-app__read_inbound', input: {} }]],
    [
      'user',
      [
        {
          type: 'tool_result',
          tool_use_id: 'call',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                messages: [metadata('earlier'), metadata(chosen)],
              }),
            },
          ],
        },
      ],
    ],
    ['assistant', [{ type: 'text', text: 'Later answer' }]],
  ] as const
  const ids = content.map((_, i) => `e150ee6b-0646-45f6-a0a4-b0053c347b5${i}`)
  const original = content
    .map(([type, content], i) =>
      JSON.stringify({
        type,
        uuid: ids[i],
        parentUuid: ids[i - 1] ?? null,
        sessionId,
        isSidechain: false,
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd,
        message: { role: type, content },
      }),
    )
    .join('\n')
  mkdirSync(project, { recursive: true })
  writeFileSync(file, original)

  const rewind = async (messageId: string) => {
    const controlId = newUlid()
    writeControl(x.home, {
      v: 1,
      action: 'rewind',
      reason: 'control',
      thread_id: 'trip',
      control_id: controlId,
      message_ids: [messageId],
      at: x.clock.iso(),
    })
    await x.w.tick()
    return readRewindResult(x.home, 'trip')
  }
  expect(await rewind(`m_${newUlid()}`)).toMatchObject({ ok: false })
  expect(x.w.runner.entryOf('trip')?.session_id).toBe(sessionId)
  expect(await rewind(chosen)).toMatchObject({ ok: true })
  const fork = fileSdkStore(x.home).load().trip?.entry.session_id
  expect(fork).toBeTruthy()
  expect(fork).not.toBe(sessionId)
  const saved = readFileSync(join(project, `${fork}.jsonl`), 'utf8')
  expect(saved).toContain(chosen)
  expect(saved).not.toContain('Later answer')
  expect(readFileSync(file, 'utf8')).toBe(original)
  x.wake('trip')
  await x.w.tick()
  expect(x.sdk.last().options.resume).toBe(fork)
})

// #2422: the message that met a missing folder is kept, and Talos is opened again with the folder back
describe('a saved start whose folder was missing', () => {
  const M1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T41C'
  function reopened(threads: () => WorkerThread[] | null) {
    const x = rig(threads as () => WorkerThread[])
    fileSdkStore(x.home).save('trip', {
      entry: WorkerEntry.parse({
        state: 'failed',
        tmux: 't-trip',
        cwd: SDK.cwd,
        runtime: 'sdk',
        error: {
          code: 'start_failed',
          detail: `the folder ${SDK.cwd} cannot be resolved, so no session starts`,
          at: x.clock.iso(),
        },
      }),
      start: null,
      owed: true,
    })
    const db = new Database(join(x.home, 'history.sqlite'))
    const store = new WorkerStore(db)
    store.addRoute({
      message_id: M1,
      thread_id: 'trip',
      notification: { content: 'x', meta: { message_id: M1, kind: 'text' } } as unknown as Notification,
      woke_at: x.clock.now(),
      deadline_at: x.clock.now(),
      cold: true,
    })
    const owed = () => JSON.parse(readFileSync(sdkWorkersPath(x.home), 'utf8')).threads.trip.sdk_owed === true
    const open = async () => {
      await x.w.runner.restore()
      await x.w.tick()
      await flush()
    }
    return { ...x, store, db, owed, open }
  }

  it('starts for the message that still waits, once', async () => {
    const x = reopened(() => [SDK])
    await x.open()
    await x.w.tick()
    expect(x.sdk.children).toHaveLength(1)
    expect(x.sdk.last().inputs).toHaveLength(1)
    x.db.close()
  })

  const gone: Array<[string, (s: WorkerStore, now: number) => unknown]> = [
    ['Main took', (s, now) => s.claimMainHandover(M1, now)],
    ['the owner dropped', (s, now) => s.supersede(M1, 'trip', now, 'dropped')],
  ]
  for (const [who, end] of gone)
    for (const late of [false, true])
      it(`starts nothing for a message ${who}${late ? ', with the list read late' : ''}`, async () => {
        let list: WorkerThread[] | null = late ? null : [SDK]
        const x = reopened(() => list)
        end(x.store, x.clock.now())
        await x.open()
        list = [SDK]
        await x.w.tick()
        await flush()
        expect(x.sdk.children).toHaveLength(0)
        expect(x.owed()).toBe(false)
        x.db.close()
      })
})
