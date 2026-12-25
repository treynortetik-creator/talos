// R3-1, R3-2, R3-3: the switch-hold stamp (`sdk_switching_until`) on the paths production takes. The supervisor never calls switchOut for
// a thread that is sdk again; it calls the wiring tick. (R3-1) a flip back to sdk seen by the tick clears the stamp; (R3-2) the owner's stop
// clears it; (R3-3) a bridge restart in the middle of a pane-wait hold leaves the runner's window and the router's stamp with one end, so a
// message the router gave to Main is not started on the SDK side as well. (#2274) the wait for a slot has its own two minutes, from when the
// pane lets go.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { readLiveReply, threadLiveReplyOwners } from '../../src/sdk-thread/live-reply.ts'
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
  let slotsFull = false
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
      loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
      sessionSaved: () => true,
      newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
      maxLive: () => 1,
      liveElsewhere: () => (slotsFull ? 1 : 0),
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
    fillSlots: (on: boolean) => {
      slotsFull = on
    },
  }
}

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

describe('#2274: a pane that lets go while every slot is taken', () => {
  /** A message held for the pane for `ms`; then the pane lets go with the slots full, and the runner has looked again. */
  async function letGo(ms: number) {
    const x = rig()
    const b = x.bridge()
    await b.w.runner.restore()
    x.paneHolding(true)
    x.wake('trip')
    await b.w.tick()
    await flush()
    await pass(x, ms)
    x.fillSlots(true)
    x.paneHolding(false)
    await pass(x, 2_000)
    return { x, b }
  }
  /** Time goes by in the runner's own steps: each retry that falls due is run before the next. */
  async function pass(x: ReturnType<typeof rig>, ms: number) {
    for (let left = ms; left > 0; left -= 2_000) {
      x.clock.advance(Math.min(left, 2_000))
      await flush()
    }
  }

  it('waits for a slot, and starts when one frees within two minutes', async () => {
    const { x, b } = await letGo(5 * 60_000)
    expect(x.audits).not.toContain('sdk_hold_expired')
    await pass(x, 100_000)
    expect(x.audits).not.toContain('sdk_hold_expired')
    expect(b.sdk.children.length).toBe(0)
    x.fillSlots(false)
    await pass(x, 30_000)
    expect(b.sdk.children.length).toBe(1)
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
  })

  it('gives up after its two minutes, with the router told to wait until then', async () => {
    const { x, b } = await letGo(5 * 60_000)
    await pass(x, 118_000)
    expect(x.audits).not.toContain('sdk_hold_expired')
    // the router still holds the message: its deadline (with one more cold wait) comes only after the runner has let go
    expect(sdkSwitchingUntil(x.home, 'trip') ?? 0).toBeGreaterThan(x.clock.now())
    await pass(x, 34_000)
    expect(x.audits).toContain('sdk_hold_expired')
    expect(sdkSwitchingUntil(x.home, 'trip')).toBeNull()
    x.fillSlots(false)
    await pass(x, 60_000)
    expect(b.sdk.children.length).toBe(0)
  })
})

describe("a thread's reply while it is written (#1720)", () => {
  it('is in the thread’s own file while its session writes, and gone when the session is stopped', async () => {
    const x = rig()
    const b = x.bridge()
    x.wake('trip')
    await b.w.tick()
    const say = (event: unknown) => b.sdk.last().say({ type: 'stream_event', parent_tool_use_id: null, event })
    const content_block = { type: 'tool_use', id: 'toolu_1', name: 'mcp__talos-app__reply' }
    say({ type: 'content_block_start', index: 0, content_block })
    const partial_json = '{"thread_id":"trip","text":"Half'
    say({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })
    await flush()
    expect(readLiveReply(x.home, 'trip')).toMatchObject({ text: 'Half', pid: process.pid })
    await b.w.runner.stop('trip')
    expect(threadLiveReplyOwners(x.home)).toEqual([])
  })
})
