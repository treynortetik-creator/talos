// R3-1, R3-2, R3-3: the switch-hold stamp (`sdk_switching_until`) on the paths production takes. The supervisor never calls switchOut for
// a thread that is sdk again; it calls the wiring tick. (R3-1) a flip back to sdk seen by the tick clears the stamp; (R3-2) the owner's stop
// clears it; (R3-3) a bridge restart in the middle of a pane-wait hold leaves the runner's window and the router's stamp with one end, so a
// message the router gave to Main is not started on the SDK side as well.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { sdkSwitchingUntil, writeWake } from '../../src/worker/files.ts'
import { SDK_HOLD_S } from '../../src/worker-lifecycle/switch.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SDK = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const }
const CLI = { ...FAKE_THREAD, id: 'trip' }

function rig() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-swhold-')))
  dirs.push(home)
  const clock = fakeClock()
  let runtime: 'sdk' | 'cli' = 'sdk'
  let paneHolds = false
  const audits: string[] = []
  /** One bridge: a wiring on this home, with its own fake query. A second call is the restarted bridge. */
  const bridge = () => {
    const sdk = fakeSdkQuery()
    const w = createSdkRunner({
      sealOk: () => true,
      post: async () => 'sent',
      home,
      threads: () => [runtime === 'sdk' ? SDK : CLI],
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
      audit: (e) => void audits.push(e),
      clock,
      queryFn: sdk.queryFn as unknown as SdkQueryFn,
      options: { realFile: (p) => p },
    })
    return { w, sdk }
  }
  const wake = (thread: string) =>
    writeWake(home, {
      v: 1,
      thread_id: thread,
      message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
      at: clock.iso(),
      reason: 'message',
      action: 'pointer',
    })
  return {
    home,
    clock,
    audits,
    bridge,
    wake,
    flip: (to: 'sdk' | 'cli') => {
      runtime = to
    },
    paneHolding: (on: boolean) => {
      paneHolds = on
    },
  }
}

/** A session in a turn that runs, then the thread leaves sdk: the runner has stamped its hold. */
async function stamped() {
  const x = rig()
  const b = x.bridge()
  await b.w.runner.restore()
  x.wake('trip')
  await b.w.tick()
  await flush()
  expect(b.sdk.children.length).toBe(1) // the turn runs
  x.flip('cli')
  await b.w.tick() // the supervisor's own tick sees the flip: switchOut stamps the hold
  await flush()
  expect(sdkSwitchingUntil(x.home, 'trip')).not.toBeNull()
  return { x, b }
}

describe('R3-1: a flip back to sdk, seen by the wiring tick, takes the stamp away', () => {
  it('clears sdk_switching_until without a switchOut call', async () => {
    const { x, b } = await stamped()
    x.flip('sdk') // flipped back before the turn ended
    await b.w.tick() // production only ticks: the thread is in the sdk list again, switchOut is not asked
    await flush()
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
  })

  it('keeps the stamp while the runner waits for a pane that still holds the thread', async () => {
    const x = rig()
    const b = x.bridge()
    await b.w.runner.restore()
    x.paneHolding(true)
    x.wake('trip')
    await b.w.tick()
    await flush()
    const until = sdkSwitchingUntil(x.home, 'trip')
    expect(until).toBe(x.clock.now() + SDK_HOLD_S * 1000)
    await b.w.tick() // a message is still waiting for the pane: the router must go on waiting too
    await flush()
    expect(sdkSwitchingUntil(x.home, 'trip')).toBe(until)
  })
})

describe('R3-2: the owner’s stop takes the stamp away', () => {
  it('clears sdk_switching_until', async () => {
    const { x, b } = await stamped()
    await b.w.runner.stop('trip')
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
  })
})

describe('R3-3: a restart in the middle of a pane-wait hold', () => {
  it('ends the runner’s wait where the router’s stamp ends, so the message is handled once', async () => {
    const x = rig()
    const b1 = x.bridge()
    await b1.w.runner.restore()
    x.paneHolding(true) // the pane is in a long turn
    const t0 = x.clock.now()
    x.wake('trip')
    await b1.w.tick()
    await flush()
    const until = sdkSwitchingUntil(x.home, 'trip')
    expect(until).toBe(t0 + SDK_HOLD_S * 1000)
    // twenty minutes in, the bridge restarts
    x.clock.advance(20 * 60_000)
    b1.w.runner.detach()
    const b2 = x.bridge()
    await b2.w.runner.restore()
    await b2.w.tick() // the first good list: the owed message is looked at again
    await flush()
    expect(sdkSwitchingUntil(x.home, 'trip')).toBe(until) // the stamp keeps its old end
    // just past the stamp's end the router's hold is over and Main has the message: the runner has let go of it as well
    x.clock.advance(10 * 60_000 + 5_000)
    await flush()
    expect(x.audits).toContain('sdk_hold_expired')
    expect(b2.w.runner.owedIds()).toEqual([])
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
    // the pane lets go later: nothing is started for a message Main already answers
    x.paneHolding(false)
    x.clock.advance(60_000)
    await b2.w.tick()
    await flush()
    expect(b2.sdk.children.length).toBe(0)
  })
})
