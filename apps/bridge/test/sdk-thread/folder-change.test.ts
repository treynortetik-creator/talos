// A thread's saved conversation belongs to the folder it ran in. A start that never got to a turn in another folder must not cost it.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { makeDescendantWatch } from '../../src/sdk-thread/descendants.ts'
import { DEFAULT_BOUNDS } from '../../src/sdk-thread/group.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { sessionSaved } from '../../src/supervisor/cli.ts'
import { dedicatedThreads } from '../../src/supervisor/workers-wiring.ts'
import { writeWake } from '../../src/worker/files.ts'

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
  /** Is a process group of the last bridge's still there, and unkillable? */
  let oldGroup = false
  const refused = new Set<string>()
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
        if (refused.has(r.thread.cwd))
          return { refused: { code: 'start_failed', detail: 'this folder cannot be used' } }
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
      bounds: { ...DEFAULT_BOUNDS, termMs: 0, killMs: 0, graceMs: 0 },
      proc: {
        identity: { processStartTime: () => (oldGroup ? 'old start' : 'another'), processGroup: () => process.pid },
        sleep: async () => {},
        signal: () => true,
        watch: makeDescendantWatch({ read: async () => [] }),
      },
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
  type Saved = Record<string, unknown>
  const saved = (): Saved => JSON.parse(readFileSync(sdkWorkersPath(home), 'utf8')).threads.trip
  return {
    root,
    a,
    b,
    sdk,
    clock,
    /** The thread's entry in sdk-workers.json, and a change made to it while no bridge runs. */
    saved,
    edit: (change: (e: Saved) => Saved) =>
      writeFileSync(sdkWorkersPath(home), JSON.stringify({ v: 1, threads: { trip: change(saved()) } })),
    hang: () => {
      hangs = true
    },
    unhang: () => {
      hangs = false
    },
    oldGroup: (there: boolean) => {
      oldGroup = there
    },
    tick: async () => {
      await w.tick()
      await flush()
    },
    refused,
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

describe('a start in another folder that never ran a turn', () => {
  for (const restart of [false, true])
    it(`keeps the conversation: the old folder set back resumes it${restart ? ', after a bridge restart too' : ''}`, async () => {
      const x = rig()
      const id = await x.talkedInA()
      x.set({ cwd: x.b })
      x.refused.add(x.b)
      for (let k = 0; k < 6; k++) await x.message() // each message tries again
      expect(x.runner().stateOf('trip')).toBe('failed')
      if (restart) await x.restartBridge()
      x.set({ cwd: x.a })
      await x.message()
      expect(x.starts.at(-1)).toEqual({ cwd: x.a, id, resume: true })
    })

  it('keeps it when the session came up there, was sent nothing and was parked', async () => {
    const x = rig()
    const id = await x.talkedInA()
    x.set({ cwd: x.b })
    await x.runner().notify('trip', 'resume')
    expect(x.runner().stateOf('trip')).toBe('idle')
    expect(x.starts.at(-1)).toMatchObject({ cwd: x.b, resume: false })
    await x.runner().park('trip', 'owner')
    x.set({ cwd: x.a })
    await x.message()
    expect(x.starts.at(-1)).toEqual({ cwd: x.a, id, resume: true })
  })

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
    expect(x.saved().sdk_moved_from).toBeUndefined()
  }

  it('keeps the conversation over a planned restart, when the idle thread was restarted in the new folder by itself', async () => {
    const x = rig()
    const id = await x.talkedInA()
    await x.runner().notify('trip', 'resume')
    x.set({ cwd: x.b })
    for (let i = 0; i < 40 && x.starts.at(-1)!.cwd !== x.b; i++) {
      x.clock.advance(5000)
      await x.tick()
    }
    expect(x.starts.at(-1)!.cwd).toBe(x.b)
    expect(x.runner().stateOf('trip')).toBe('idle')
    await x.runner().drain(1000)
    await x.restartBridge()
    await goesOn(x, id)
  })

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

describe('an entry with no record of its launch (an older build wrote it)', () => {
  for (const [what, folder, refused] of [
    ['is refused', 'b', true],
    ['is not there', 'nowhere', true],
    ['came up and the bridge went away', 'b', false],
  ] as const)
    it(`keeps the conversation when the new folder ${what}`, async () => {
      const x = rig()
      const id = await x.talkedInA()
      x.runner().detach()
      x.edit(({ launched: _, ...e }) => e)
      await x.restartBridge()
      const to = join(x.root, folder)
      x.set({ cwd: to })
      if (refused) x.refused.add(to)
      await x.runner().notify('trip', 'resume')
      expect(x.runner().stateOf('trip')).toBe(refused ? 'failed' : 'idle')
      if (!refused) await x.restartBridge()
      x.set({ cwd: x.a })
      await x.message()
      expect(x.starts.at(-1)).toEqual({ cwd: x.a, id, resume: true })
    })
})
