// A thread's saved conversation belongs to the folder it ran in. A start that never got to a turn in another folder must not cost it.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { sessionSaved } from '../../src/supervisor/cli.ts'
import { dedicatedThreads } from '../../src/supervisor/workers-wiring.ts'
import { writeWake } from '../../src/worker/files.ts'
import { giveSession } from '../../src/worker-lifecycle/index.ts'

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** The runner as the supervisor builds it, its thread list read from a raw config.json. */
function rig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-folder-')))
  dirs.push(root)
  const [home, agent, a, b] = ['home', 'agent', 'a', 'b'].map((n) => join(root, n)) as [string, string, string, string]
  for (const d of [home, agent, a, b]) mkdirSync(d)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  let hangs = false // from here on a session never finishes starting
  const starts: Array<{ cwd: string; id: string; resume: boolean }> = []

  let opts: unknown = { cwd: a }
  let n = 0
  const make = () =>
    createSdkRunner({
      home,
      sealOk: () => true,
      threads: () =>
        dedicatedThreads(
          {
            default_thread: 'general',
            dedicated: { enabled: true },
            threads: [
              { id: 'general', name: 'General', kind: 'general' },
              { id: 'trip', name: 'Trip', kind: 'topic', session: 'dedicated', runtime: 'sdk', session_opts: opts },
            ],
          },
          agent,
        ),
      plan: (r) => {
        starts.push({ cwd: r.thread.cwd, id: r.sessionId, resume: r.resume })
        return {
          launch: {
            session: 't-trip',
            argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
            cwd: r.thread.cwd,
            env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
          },
          settingsJSON: '{}',
          cwd: r.thread.cwd,
        }
      },
      post: async () => 'sent',
      loginEnv: () => ({ PATH: '/usr/bin', HOME: root }),
      sessionSaved: (cwd, id) => sessionSaved(cwd, id, join(root, '.claude')),
      newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`,
      maxLive: () => null,
      liveElsewhere: () => 0,
      audit: () => {},
      clock,
      queryFn: ((p) => {
        const q = (sdk.queryFn as unknown as SdkQueryFn)(p)
        if (hangs) q.initializationResult = () => new Promise(() => {})
        return q
      }) as SdkQueryFn,
      options: { realFile: (p) => p },
    })
  let w = make()
  const message = async () => {
    writeWake(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
      at: clock.iso(),
      reason: 'message',
      action: 'pointer',
    })
    await w.tick()
    await flush()
  }
  /** One turn in folder A, then the session parks with its conversation saved. */
  const talkedInA = async () => {
    await w.runner.restore()
    await message()
    const first = starts.at(-1)!
    expect(first).toMatchObject({ cwd: a, resume: false })
    const project = join(root, '.claude', 'projects', a.replace(/[^A-Za-z0-9]/g, '-'))
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, `${first.id}.jsonl`), '{}\n')
    sdk.last().finishTurn()
    await flush()
    await w.runner.park('trip', 'owner')
    await flush()
    expect(w.runner.stateOf('trip')).toBe('parked')
    return first.id
  }
  return {
    a,
    b,
    sdk,
    home,
    saveIn: (folder: string, id: string) => {
      const project = join(root, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'))
      mkdirSync(project, { recursive: true })
      writeFileSync(join(project, `${id}.jsonl`), '{}\n')
    },
    hang: () => {
      hangs = true
    },
    unhang: () => {
      hangs = false
    },
    tick: async () => {
      await w.tick()
      await flush()
    },

    starts,

    message,
    talkedInA,
    set: (o: unknown) => {
      opts = o
    },
    restartBridge: async () => {
      w.runner.detach()
      w = make()
      await w.runner.restore()
    },
    runner: () => w.runner,
  }
}

describe('switching folders', () => {
  it('a turn in the new folder makes the change real: its own conversation, the old id kept in the history', async () => {
    const x = rig()
    const id = await x.talkedInA()
    x.set({ cwd: x.b })
    await x.message()
    expect(x.starts.at(-1)).toMatchObject({ cwd: x.b, resume: false })
    x.sdk.last().finishTurn()
    await flush()
    await x.runner().park('trip', 'owner')
    expect(x.runner().entryOf('trip')).toMatchObject({ session_id: x.starts.at(-1)!.id, previous_ids: [id] })
  })
})

describe('a bridge that goes away before a turn ran in the new folder', () => {
  /** Set back to A, the next message resumes the conversation held there. */
  const goesOn = async (x: ReturnType<typeof rig>, id: string) => {
    x.set({ cwd: x.a })
    await x.message()
    expect(x.starts.at(-1)).toEqual({ cwd: x.a, id, resume: true })
    expect(x.runner().entryOf('trip')).toMatchObject({ session_id: id, previous_ids: [], cwd: x.a })
  }

  it('keeps it when the bridge died while the session was still starting there', async () => {
    const x = rig()
    const id = await x.talkedInA()
    x.set({ cwd: x.b })
    x.hang()
    void x.runner().notify('trip', 'resume')
    await flush()
    expect(x.runner().stateOf('trip')).toBe('starting')
    x.unhang()
    await x.restartBridge()
    await goesOn(x, id)
  })
})

it('an unreadable folder holds the incoming terminal conversation through restart until corrected', async () => {
  const x = rig()
  const id = 'cccccccc-0000-4000-8000-000000000009'
  x.saveIn(x.a, id)
  x.set({ cwd: '~/a' })
  await x.runner().restore()
  giveSession(x.home, 'trip', id, true, null)
  await x.tick()
  await x.restartBridge()
  await x.message()
  expect(x.starts).toEqual([])
  x.set({ cwd: x.a })
  await x.message()
  expect(x.starts).toEqual([{ cwd: x.a, id, resume: true }])
})
