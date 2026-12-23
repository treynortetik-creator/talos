// A thread's saved conversation belongs to the folder it ran in. A folder setting nobody can read is not the agent folder.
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

type Raw = Record<string, unknown>
const ID = 'cccccccc-0000-4000-8000-000000000009'

/** The runner as the supervisor builds it, its thread list read from a raw config.json. `sub`: trip is a sub-thread of `lead`. */
function rig(sub = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-folder-')))
  dirs.push(root)
  const [home, agent, a] = ['home', 'agent', 'a'].map((n) => join(root, n)) as [string, string, string]
  for (const d of [home, agent, a, join(a, 'sub')]) mkdirSync(d)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  const starts: Array<{ cwd: string; id: string; resume: boolean }> = []
  let opts: unknown = { cwd: a }
  let trip: Raw = sub ? { parent_id: 'lead' } : {}
  let lead: Raw = { session_opts: { cwd: a } }
  let runtime = 'sdk'
  let refuse: string | null = null
  let late: string | null = null
  const audits: string[] = []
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
              ...(sub ? [{ id: 'lead', name: 'Lead', kind: 'topic', ...lead }] : []),
              { id: 'trip', name: 'Trip', kind: 'topic', session: 'dedicated', runtime, session_opts: opts, ...trip },
            ],
          },
          agent,
        ),
      plan: (r) => {
        if (refuse) return { refused: { code: 'start_failed', detail: refuse } }
        starts.push({ cwd: r.thread.cwd, id: r.sessionId, resume: r.resume })
        return {
          launch: {
            session: 't-trip',
            argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
            cwd: r.thread.cwd,
            env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
            ...(late ? { beforeStart: () => late } : {}),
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
      audit: (e) => void audits.push(e),
      clock,
      queryFn: sdk.queryFn as unknown as SdkQueryFn,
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
  const saveIn = (folder: string, id: string) => {
    const project = join(root, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'))
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, `${id}.jsonl`), '{}\n')
  }
  /** One turn in `folder`, then the session parks with its conversation saved. */
  const talkedIn = async (folder: string) => {
    await w.runner.restore()
    await message()
    const first = starts.at(-1)!
    expect(first).toMatchObject({ cwd: folder, resume: false })
    saveIn(folder, first.id)
    sdk.last().finishTurn()
    await flush()
    await w.runner.park('trip', 'owner')
    await flush()
    expect(w.runner.stateOf('trip')).toBe('parked')
    return first.id
  }
  return {
    a,
    agent,
    sdk,
    starts,
    message,
    talkedIn,
    talkedInA: () => talkedIn(a),
    saveIn,
    home,
    audits,
    tick: async () => {
      await w.tick()
      await flush()
    },
    /** The bridge goes away and a new one reads what it left. */
    restart: async () => {
      w.runner.detach()
      w = make()
      await w.runner.restore()
      await flush()
    },
    setTrip: (o: Raw) => {
      trip = o
    },
    setLead: (o: Raw) => {
      lead = o
    },
    setRuntime: (r: string) => {
      runtime = r
    },
    refuse: (why: string | null) => {
      refuse = why
    },
    /** The plan holds, and the last check before the session starts refuses (after the start has taken the new folder's launch record). */
    refuseLate: (why: string | null) => {
      late = why
    },
    set: (o: unknown) => {
      opts = o
    },
    runner: () => w.runner,
  }
}

describe('a folder setting that cannot be read', () => {
  it('starts nothing in the agent folder, and the conversation goes on once the setting is fixed', async () => {
    const x = rig()
    const id = await x.talkedInA()
    x.set({ cwd: '~/a' }) // a hand edit: the folder has to be an absolute path
    await x.message()
    // Claude Code finds a conversation only from the folder it ran in: resumed in the agent folder it exits
    if (x.starts.at(-1)!.cwd === x.agent) x.sdk.last().exit(1)
    await flush()
    x.set({ cwd: x.a })
    await x.message()
    expect(x.starts.at(-1)).toEqual({ cwd: x.a, id, resume: true })
    expect(x.starts.filter((s) => s.cwd === x.agent)).toEqual([])
  })

  // every way the setting can be there and not be a path
  const UNREADABLE: Array<[string, unknown]> = [
    ['a home shortcut', { cwd: '~/a' }],
    ['a relative path', { cwd: 'a' }],
    ['empty text', { cwd: '' }],
    ['a control character', { cwd: `/a${String.fromCharCode(7)}` }],
    ['a path too long', { cwd: `/${'a'.repeat(600)}` }],
    ['a number', { cwd: 5 }],
    ['a list', { cwd: ['/a'] }],
    ['session_opts as text', 'x'],
    ['session_opts as a list', []],
  ]

  for (const restart of [false, true])
    for (const [name, bad] of [...UNREADABLE, ['null', { cwd: null }] as [string, unknown]])
      it(`${name}: the conversation is kept${restart ? ' across a bridge restart' : ''}`, async () => {
        const x = rig()
        const id = await x.talkedInA()
        const before = x.starts.length
        x.set(bad)
        await x.message()
        expect(x.starts.length).toBe(before)
        expect(x.runner().entryOf('trip')?.error?.detail).toContain('cannot be read')
        if (restart) await x.restart()
        x.set({ cwd: x.a })
        await x.message()
        expect(x.starts.at(-1)).toEqual({ cwd: x.a, id, resume: true })
      })

  describe('of a sub-thread', () => {
    for (const restart of [false, true])
      for (const [name, bad] of UNREADABLE) {
        const then = `the conversation is kept${restart ? ' across a bridge restart' : ''}`
        const kept = async (
          x: ReturnType<typeof rig>,
          folder: string,
          id: string,
          breakIt: () => void,
          fix: () => void,
        ) => {
          const before = x.starts.length
          breakIt()
          await x.message()
          expect(x.starts.length).toBe(before)
          expect(x.runner().entryOf('trip')?.error?.detail).toMatch(/can(no|')t be read/)
          if (restart) await x.restart()
          fix()
          await x.message()
          expect(x.starts.at(-1)).toEqual({ cwd: folder, id, resume: true })
          expect(x.audits).not.toContain('sdk_store_unwritable')
        }
        it(`its parent’s, which it shares, ${name}: ${then}`, async () => {
          const x = rig(true)
          x.set({})
          const id = await x.talkedInA()
          await kept(
            x,
            x.a,
            id,
            () => x.setLead({ session_opts: bad }),
            () => x.setLead({ session_opts: { cwd: x.a } }),
          )
        })
      }
  })

  // the pane engine leaves the conversation in a file; the Mac app's has no folder in it
  describe('while a conversation comes over from a terminal session', () => {
    for (const withFolder of [false, true])
      for (const owed of [false, true])
        for (const restart of [false, true]) {
          const how = `${withFolder ? 'with' : 'without'} its folder, ${owed ? 'a message owed' : 'nothing owed'}${restart ? ', a bridge restart between' : ''}`
          it(`${how}: it is not started in the agent folder, and goes on once fixed`, async () => {
            const x = rig()
            x.saveIn(x.a, ID)
            x.set({ cwd: '~/a' })
            await x.runner().restore()
            giveSession(x.home, 'trip', ID, owed, withFolder ? x.a : null)
            await x.tick()
            expect(x.starts).toEqual([])
            if (restart) await x.restart()
            await x.message()
            expect(x.starts).toEqual([])
            expect(x.runner().entryOf('trip')?.error?.detail).toContain('session_opts.cwd cannot be read')
            x.set({ cwd: x.a })
            await x.message()
            expect(x.starts).toEqual([{ cwd: x.a, id: ID, resume: true }])
          })
        }
  })
})

describe('a start the plan refuses', () => {
  for (const restart of [false, true])
    it(`keeps the conversation of the folder before it${restart ? ' across a bridge restart' : ''}`, async () => {
      const x = rig()
      const id = await x.talkedInA()
      const before = x.starts.length
      x.set({ cwd: join(x.a, 'sub') }) // a folder that is there, and that no session may use
      x.refuse('the folder must be inside your home folder')
      await x.message()
      expect(x.starts.length).toBe(before)
      if (restart) await x.restart()
      x.refuse(null)
      x.set({ cwd: x.a })
      await x.message()
      expect(x.starts.at(-1)).toEqual({ cwd: x.a, id, resume: true })
    })

  it('keeps a conversation that came over without its folder', async () => {
    const x = rig()
    x.saveIn(x.a, ID)
    x.set({ cwd: `${x.a}-typo` })
    x.refuse('the folder does not exist')
    await x.runner().restore()
    giveSession(x.home, 'trip', ID, true)
    await x.tick()
    expect(x.runner().stateOf('trip')).toBe('failed')
    await x.restart()
    x.refuse(null)
    x.set({ cwd: x.a })
    await x.message()
    expect(x.starts).toEqual([{ cwd: x.a, id: ID, resume: true }])
  })
})
