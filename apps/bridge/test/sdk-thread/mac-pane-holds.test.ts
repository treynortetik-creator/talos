// The Mac's panes are the Swift app's, not the bridge lifecycle's (which refuses every thread there): the runner must not start a thread
// while the app's workers.json still lists it, or a new conversation would open beside the pane's. The app drops the entry only after it
// left `session-handoff` (apps/desktop WorkerSdkHandover.swift). Also holds the hand-over file's text to the vectors the app's Swift tests read.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { macAppHome } from '../../src/supervisor/main-config.ts'
import { appHoldsThread, startSupervisorSdk, superviseHost } from '../../src/supervisor/sdk-mac-host.ts'
import { writeControl, writeWake } from '../../src/worker/files.ts'
import { takeHandoff } from '../../src/worker-lifecycle/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmpHome = () => {
  const h = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkmac-')))
  dirs.push(h)
  return h
}
const putWorkers = (home: string, body: string) => writeFileSync(join(home, 'workers.json'), body)
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

describe('the app holds a thread while workers.json lists it', () => {
  it('lists, resting or not, hold; absent does not; a file that cannot be read holds', () => {
    const home = tmpHome()
    expect(appHoldsThread(home, 'trip')).toBe(false) // no app has run
    putWorkers(home, JSON.stringify({ v: 1, threads: { trip: { state: 'parked' } } }))
    expect(appHoldsThread(home, 'trip')).toBe(true) // resting: its id is not handed over yet
    expect(appHoldsThread(home, 'garden')).toBe(false)
    putWorkers(home, JSON.stringify({ v: 1, threads: {} }))
    expect(appHoldsThread(home, 'trip')).toBe(false) // handed over: the entry went after the file was written
    putWorkers(home, JSON.stringify({ v: 1, threads: {}, unreadable_threads: { trip: '{}' } }))
    expect(appHoldsThread(home, 'trip')).toBe(true) // an entry the app set aside is still its own
    putWorkers(home, '{')
    expect(appHoldsThread(home, 'trip')).toBe(true)
    putWorkers(home, JSON.stringify({ v: 1, threads: [1] }))
    expect(appHoldsThread(home, 'trip')).toBe(true)
  })

  const rig = (platform: NodeJS.Platform = 'darwin') => {
    const userHome = tmpHome()
    const home = macAppHome(userHome)
    mkdirSync(home, { recursive: true })
    const audits: Array<[string, Record<string, string> | undefined]> = []
    const posts: Array<[text: string, quiet: boolean | undefined]> = []
    const sdk = fakeSdkQuery()
    let plans = 0
    const w = (() => {
      const was = superviseHost.platform
      superviseHost.platform = platform
      try {
        return startSupervisorSdk(
          {
            home,
            port: () => ({
              post: async (_t: string, text: string, quiet?: boolean) => {
                posts.push([text, quiet])
                return 'sent'
              },
              launch: {
                plan: () => {
                  plans++
                  return { refused: { code: 'start_failed', detail: 'x' } }
                },
                sessionSaved: () => true,
              },
            }),
            configReaders: { threads: () => [{ ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const }] },
            audit: (e: string, f?: Record<string, string>) => void audits.push([e, f]),
            link: { owns: () => false, live: () => 0, bind: () => {} },
            lifecycle: () => null, // the bridge's own lifecycle holds nothing on a Mac
            queryFn: sdk.queryFn as unknown as SdkQueryFn,
            clock: fakeClock(),
            resolveClaude: () => null,
          } as never,
          userHome,
        )
      } finally {
        superviseHost.platform = was
      }
    })()
    const wake = () =>
      writeWake(home, {
        v: 1,
        thread_id: 'trip',
        message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
        at: fakeClock().iso(),
        reason: 'message',
        action: 'pointer',
      })
    const why = () => audits.filter(([e]) => e === 'sdk_start_held').map(([, f]) => f?.why)
    return { home, w, wake, why, posts, plans: () => plans }
  }

  it('a message for a thread the app still holds waits, owed, and nothing is planned', async () => {
    const x = rig()
    putWorkers(x.home, JSON.stringify({ v: 1, threads: { trip: { state: 'live' } } }))
    await x.w.runner.restore()
    x.wake()
    await x.w.tick()
    await flush()
    expect(x.why()).toEqual(['the pane engine still holds this thread'])
    expect(x.plans()).toBe(0)
  })

  it('once the entry is gone the hold is no longer the pane’s', async () => {
    const x = rig()
    putWorkers(x.home, JSON.stringify({ v: 1, threads: {} }))
    await x.w.runner.restore()
    x.wake()
    await x.w.tick()
    await flush()
    expect(x.why()).not.toContain('the pane engine still holds this thread')
  })

  for (const platform of ['darwin', 'linux'] as const)
    it(`a line about what Talos did by itself reaches the port as quiet, a tap’s line does not (${platform})`, async () => {
      const x = rig(platform)
      putWorkers(x.home, JSON.stringify({ v: 1, threads: {} }))
      await x.w.runner.restore()
      // two hours old: refused with a line, whatever the thread is doing
      const at = new Date(fakeClock().now() - 2 * 3_600_000).toISOString()
      const park = { v: 1 as const, thread_id: 'trip', message_ids: [], at, action: 'park' as const }
      writeControl(x.home, { ...park, reason: 'governor' })
      await x.w.tick()
      await flush()
      writeControl(x.home, { ...park, reason: 'control', by: 'owner' })
      await x.w.tick()
      await flush()
      expect(x.posts.map(([, quiet]) => quiet)).toEqual([true, false])
    })
})

describe('the hand-over file’s text (the same vectors as the app’s Swift tests)', () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), '../../../desktop/Tests/Fixtures/sdk-handoff/vectors.json')
  const v = JSON.parse(readFileSync(file, 'utf8')) as {
    cases: Array<{ name: string; text: string; read: { sessionId: string | null; owed: boolean } | null }>
  }
  it('has the cases', () => expect(v.cases.length).toBeGreaterThanOrEqual(8))
  for (const c of v.cases)
    it(c.name, () => {
      const home = tmpHome()
      mkdirSync(join(home, 'workers', 'trip'), { recursive: true })
      writeFileSync(join(home, 'workers', 'trip', 'session-handoff'), c.text)
      expect(takeHandoff(home, 'trip')).toEqual(c.read)
    })
})
