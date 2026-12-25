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
import { sdkSwitchingUntil, writeWake } from '../../src/worker/files.ts'
import { peekHandoff } from '../../src/worker-lifecycle/switch.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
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
  it('closing the last view flips back to sdk and forgets the record', () => {
    const x = rig()
    const f = x.flip()
    f.open('trip')
    f.released('trip')
    expect(x.runtime()).toBe('sdk')
    expect(x.writes).toEqual(['trip:cli', 'trip:sdk'])
    expect(x.recorded()).toBe(false)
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
})

describe("TerminalFlip: the owner's own runtime choice wins", () => {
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
})

describe('the flip waits for idle, loses no message, leaves no stamp', () => {
  const flush = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    for (let i = 0; i < 40; i++) await Promise.resolve()
  }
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
      loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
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
})
