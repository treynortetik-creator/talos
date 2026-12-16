// Terminal on demand (SDK W4, ticket 188): "Open terminal" sets an SDK thread's runtime to `cli` (the existing switch ends the SDK child at
// idle and the pane resumes the same conversation); closing the terminal, or TERMINAL_RETURN_MS without any, sets it back. The controller
// owns no second switch: it only writes the runtime field and keeps its own small file so a restart cannot lose the deadline.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { FLIP_FILE, TERMINAL_RETURN_MS, TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { sdkSwitchingUntil, writeControl, writeWake } from '../../src/worker/files.ts'
import { peekHandoff } from '../../src/worker-lifecycle/switch.ts'
import { cleanupHomes, live } from '../worker-lifecycle/harness.ts'
import { discardTraces } from '../worker-lifecycle/trace.ts'
import { settle, world } from './switch-world.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  discardTraces()
  cleanupHomes()
})

const SDK = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const }
const CLI = { ...FAKE_THREAD, id: 'trip' }

function rig(start: 'sdk' | 'cli' = 'sdk') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-tflip-')))
  dirs.push(home)
  const clock = fakeClock()
  let runtime: 'sdk' | 'cli' = start
  const writes: string[] = []
  const starts: string[] = []
  const audits: string[] = []
  const flip = () =>
    new TerminalFlip({
      home,
      clock,
      runtime: (id) => (id === 'trip' ? runtime : null),
      setRuntime: (id, to) => {
        writes.push(`${id}:${to}`)
        runtime = to
        return true
      },
      startPane: (id) => void starts.push(id),
      audit: (e) => void audits.push(e),
    })
  const file = join(home, FLIP_FILE)
  return {
    home,
    clock,
    writes,
    starts,
    audits,
    flip,
    file,
    recorded: () => existsSync(file) && readFileSync(file, 'utf8').includes('trip'),
    runtime: () => runtime,
    set: (to: 'sdk' | 'cli') => {
      runtime = to
    },
  }
}

describe('TerminalFlip: open and return', () => {
  it('opening a terminal on an sdk thread writes runtime cli once and remembers the deadline', () => {
    const x = rig()
    const f = x.flip()
    expect(f.open('trip')).toBe('flipped')
    expect(f.open('trip')).toBe('flipped') // a second view: no second write
    expect(x.writes).toEqual(['trip:cli'])
    const rec = JSON.parse(readFileSync(x.file, 'utf8')) as Record<string, { deadline: number }>
    expect(rec.trip?.deadline).toBe(x.clock.now() + TERMINAL_RETURN_MS)
  })

  it('after the write the pane engine is asked to start the thread (each open that finds it flipped), never for a native thread', () => {
    const x = rig()
    const f = x.flip()
    f.open('trip')
    f.open('trip')
    expect(x.starts).toEqual(['trip', 'trip'])
    const y = rig('cli')
    y.flip().open('trip')
    expect(y.starts).toEqual([])
  })

  it('a thread that is cli of its own is not touched, and never flipped back', () => {
    const x = rig('cli')
    const f = x.flip()
    expect(f.open('trip')).toBe('native')
    f.released('trip')
    f.tick()
    expect(x.writes).toEqual([])
    expect(existsSync(x.file)).toBe(false)
  })

  it('an unknown thread is native (nothing to flip)', () => {
    const f = rig().flip()
    expect(f.open('nope')).toBe('native')
  })

  it('closing the last view flips back to sdk and forgets the record', () => {
    const x = rig()
    const f = x.flip()
    f.open('trip')
    f.released('trip')
    expect(x.runtime()).toBe('sdk')
    expect(x.writes).toEqual(['trip:cli', 'trip:sdk'])
    expect(x.recorded()).toBe(false)
  })

  it('the one constant is 15 minutes', () => {
    expect(TERMINAL_RETURN_MS).toBe(15 * 60_000)
  })

  it('15 minutes without any word flips back; a touch moves the deadline', () => {
    const x = rig()
    const f = x.flip()
    f.open('trip')
    x.clock.advance(10 * 60_000)
    f.touch('trip')
    x.clock.advance(10 * 60_000)
    f.tick()
    expect(x.runtime()).toBe('cli') // 10 minutes since the touch
    x.clock.advance(5 * 60_000)
    f.tick()
    expect(x.runtime()).toBe('sdk')
  })

  it('the owner turned the thread back to sdk himself: the record goes, nothing is written', () => {
    const x = rig()
    const f = x.flip()
    f.open('trip')
    x.set('sdk')
    x.writes.length = 0
    x.clock.advance(TERMINAL_RETURN_MS + 1)
    f.tick()
    expect(x.writes).toEqual([])
    expect(x.recorded()).toBe(false)
  })

  it('a failed write back keeps the record and tries again on the next tick', () => {
    const x = rig()
    let fail = true
    const f = new TerminalFlip({
      home: x.home,
      clock: x.clock,
      runtime: () => x.runtime(),
      setRuntime: (_id, to) => {
        if (to === 'sdk' && fail) throw new Error('disk full')
        x.set(to)
        return true
      },
      audit: (e) => void x.audits.push(e),
    })
    f.open('trip')
    f.released('trip')
    expect(x.runtime()).toBe('cli')
    fail = false
    f.tick()
    expect(x.runtime()).toBe('sdk')
  })

  it('keeps a reopened terminal on CLI after an earlier return write failed', () => {
    const x = rig()
    let failReturn = true
    const f = new TerminalFlip({
      home: x.home,
      clock: x.clock,
      runtime: () => x.runtime(),
      setRuntime: (_id, to) => {
        if (to === 'sdk' && failReturn) return false
        x.set(to)
        return true
      },
      audit: () => {},
    })
    expect(f.open('trip')).toBe('flipped')
    f.released('trip')
    expect(x.runtime()).toBe('cli')
    f.tick() // still closed, still failing: the return stays owed
    expect(x.runtime()).toBe('cli')
    failReturn = false
    expect(f.open('trip')).toBe('flipped')
    f.tick()
    expect(x.runtime()).toBe('cli')
    // the renewed lease still ends as usual, and a new failed return is retried
    failReturn = true
    f.released('trip')
    failReturn = false
    f.tick()
    expect(x.runtime()).toBe('sdk')
  })
})

describe("TerminalFlip: the owner's own runtime choice wins", () => {
  it('the record says who flipped it, from what, and to what', () => {
    const x = rig()
    x.flip().open('trip')
    const rec = JSON.parse(readFileSync(x.file, 'utf8')) as Record<string, Record<string, unknown>>
    expect(rec.trip).toMatchObject({ by: 'terminal', from: 'sdk', wrote: 'cli' })
  })

  it('the owner setting the runtime while a flip stands drops the record: no give-back at the deadline, none on a close', () => {
    const x = rig()
    const f = x.flip()
    f.open('trip')
    f.ownerSet('trip') // he chose cli (the same value the flip wrote): nothing in the config shows it, so the config's write path says so
    expect(x.recorded()).toBe(false)
    x.writes.length = 0
    x.clock.advance(TERMINAL_RETURN_MS + 1)
    f.tick()
    f.released('trip')
    expect(x.writes).toEqual([])
    expect(x.runtime()).toBe('cli')
  })

  it('a record that does not say the flip wrote what the config holds is never given back', () => {
    const x = rig()
    x.flip().open('trip')
    const rec = JSON.parse(readFileSync(x.file, 'utf8'))
    rec.trip.wrote = 'sdk' // a record that disagrees with the runtime the config holds
    Bun.write(x.file, JSON.stringify(rec))
    x.writes.length = 0
    x.clock.advance(TERMINAL_RETURN_MS + 1)
    x.flip().tick()
    expect(x.writes).toEqual([])
  })
})

describe('TerminalFlip: the idle timer survives a restart', () => {
  it('a second controller on the same home returns the thread at the old deadline', () => {
    const x = rig()
    x.flip().open('trip')
    x.clock.advance(14 * 60_000)
    const again = x.flip() // the restarted bridge
    again.tick()
    expect(x.runtime()).toBe('cli') // one minute left
    x.clock.advance(60_000)
    again.tick()
    expect(x.runtime()).toBe('sdk')
  })

  it('a restart in the middle of a flip (record written, config not): the record is dropped, the thread stays sdk', () => {
    const x = rig()
    x.flip().open('trip')
    x.set('sdk') // the config write never happened
    x.writes.length = 0
    const again = x.flip()
    again.tick()
    expect(x.writes).toEqual([])
    expect(x.recorded()).toBe(false)
  })

  it('an unreadable record file flips nothing', () => {
    const x = rig()
    x.flip().open('trip')
    x.writes.length = 0
    Bun.write(x.file, '{not json')
    x.clock.advance(TERMINAL_RETURN_MS * 2)
    x.flip().tick()
    expect(x.writes).toEqual([])
  })
})

describe('the flip waits for idle, loses no message, leaves no stamp', () => {
  const flush = settle
  function wired() {
    const x = rig()
    const sdk = fakeSdkQuery()
    let paneHolds = false
    const w = createSdkRunner({
      sealOk: () => true,
      post: async () => 'sent',
      home: x.home,
      threads: () => [x.runtime() === 'sdk' ? SDK : CLI],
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
      loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
      sessionSaved: () => true,
      newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
      maxLive: () => null,
      liveElsewhere: () => 0,
      paneHolds: () => paneHolds,
      audit: () => {},
      clock: x.clock,
      queryFn: sdk.queryFn as unknown as SdkQueryFn,
      options: { realFile: (p) => p },
    })
    const wake = () =>
      writeWake(x.home, {
        v: 1,
        thread_id: 'trip',
        message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
        at: x.clock.iso(),
        reason: 'message',
        action: 'pointer',
      })
    return {
      x,
      sdk,
      w,
      wake,
      paneHolds: (on: boolean) => {
        paneHolds = on
      },
    }
  }

  it('a turn that runs is not cut: the child ends only after the turn, and a message that came meanwhile is owed to the pane', async () => {
    const { x, sdk, w, wake } = wired()
    await w.runner.restore()
    wake()
    await w.tick()
    await flush()
    expect(sdk.children.length).toBe(1)
    expect(await w.runner.notify('trip')).toBe('delivered') // a second message in the running turn: steered in
    expect(await w.runner.notify('trip')).toBe('delivered') // a third, while the steer is in flight: owed after it
    const f = x.flip()
    expect(f.open('trip')).toBe('flipped')
    await w.tick()
    await flush()
    expect(sdk.last().closed).toBe(false) // mid-turn: still running
    expect(sdkSwitchingUntil(x.home, 'trip')).not.toBeNull() // the router keeps its messages from Main
    expect(sdk.last().closed).toBe(false)
    sdk.last().finishTurn() // the steer is not folded in: its own turn follows, the result is held
    await flush()
    await w.tick()
    await flush()
    expect(sdk.last().closed).toBe(false)
    sdk.last().finishTurn()
    await flush()
    await w.tick()
    await flush()
    expect(sdk.last().closed).toBe(true)
    expect(peekHandoff(x.home, 'trip')?.sessionId).not.toBeNull() // the pane resumes this id
    expect(peekHandoff(x.home, 'trip')?.owed).toBe(true) // the message that came during the flip is owed to the pane, not dropped
  })

  it('the owner stops the thread mid-flip: no stamp is left, and the deadline still brings it back', async () => {
    const { x, sdk, w, wake } = wired()
    await w.runner.restore()
    wake()
    await w.tick()
    await flush()
    const f = x.flip()
    f.open('trip')
    await w.tick()
    await flush()
    expect(sdkSwitchingUntil(x.home, 'trip')).not.toBeNull()
    await w.runner.stop('trip')
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
    expect(sdk.last().closed).toBe(true)
    x.clock.advance(TERMINAL_RETURN_MS + 1)
    f.tick()
    expect(x.runtime()).toBe('sdk')
    await w.tick()
    await flush()
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
  })

  it('a return while the first flip is still waiting for its turn leaves no stamp either', async () => {
    const { x, w, wake } = wired()
    await w.runner.restore()
    wake()
    await w.tick()
    await flush()
    const f = x.flip()
    f.open('trip')
    await w.tick()
    await flush()
    expect(sdkSwitchingUntil(x.home, 'trip')).not.toBeNull()
    f.released('trip')
    await w.tick()
    await flush()
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
  })
})

describe('one conversation id through the flip, both ways (real lifecycle, real runner, fake panes)', () => {
  it("sdk -> terminal (cli) -> back: the pane resumes the id the SDK wrote, and the SDK resumes the pane's", async () => {
    const w = world()
    await live(w.x) // a pane first, so there is a session id
    const id = w.x.m.entry('trip')?.session_id as string
    w.flip('sdk')
    await w.x.tick()
    w.x.host().exit(0)
    await w.x.tick()
    await w.x.tick()
    await w.runner.notify('trip')
    await settle()
    w.sdk.last().finishTurn()
    await settle()
    expect(w.sdk.last().options.resume).toBe(id)
    const home = w.x.home
    // The controller reads the runtime from config: here the world's current value
    let current: 'sdk' | 'cli' = 'sdk'
    const g = new TerminalFlip({
      home,
      clock: w.clock,
      runtime: () => current,
      setRuntime: (_t, to) => {
        current = to
        w.flip(to)
        return true
      },
      startPane: (thread) =>
        writeControl(home, {
          v: 1,
          thread_id: thread,
          message_ids: [],
          at: new Date(w.x.wall()).toISOString(),
          reason: 'control',
          action: 'resume',
        }),
      audit: () => {},
    })
    expect(g.open('trip')).toBe('flipped')
    await w.runner.switchOut('trip')
    // nobody calls `start` here: the flip itself asked the pane engine (a control wake, the Mac's own Resume), so the pane comes up by ticks
    for (let i = 0; i < 4; i++) await w.x.tick()
    expect(w.x.host().launches.length).toBe(2) // the first pane, and this one
    const starts = (w.x.audit as unknown as Array<[string, Record<string, string>]>).filter(
      ([e]) => e === 'worker_start',
    )
    expect(starts.at(-1)?.[1]).toMatchObject({ session: id, resume: 'yes' }) // the same conversation, resumed
    expect(w.running()).toBe(1)
    g.released('trip')
    await w.x.tick()
    w.x.host().exit(0)
    await w.x.tick()
    await w.x.tick()
    await w.runner.notify('trip')
    await settle()
    expect(w.sdk.last().options.resume).toBe(id)
    expect(w.running()).toBe(1)
  })
})
