// R2-1 and R2-2, the runner's side of a long turn during a switch. (a) cli -> sdk while the pane is in a 4 minute turn: the SDK start for
// a message that came meanwhile waits for the pane (bounded by SDK_HOLD_S, not the 120 s cap hold), keeps the message owed, and starts
// and delivers it when the pane lets go. (b) sdk -> cli during a long SDK turn: the runner records its hold (`sdk_switching_until`) so the
// router keeps the message from Main (router-switch-hold.test.ts), and the hold is gone when the entry is, or when the thread is sdk again.
import { afterEach, describe, expect, it } from 'bun:test'
import { WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { sdkSwitchingUntil } from '../../src/worker/files.ts'
import { SDK_HOLD_S } from '../../src/worker-lifecycle/switch.ts'
import { cleanupHomes, live } from '../worker-lifecycle/harness.ts'
import { discardTraces } from '../worker-lifecycle/trace.ts'
import { settle, world } from './switch-world.ts'

afterEach(() => {
  discardTraces()
  cleanupHomes()
})

describe('R2-2: cli to sdk during a 4 minute pane turn', () => {
  it('keeps the message owed past the 120 s cap hold, and the SDK session starts and delivers it when the pane parks', async () => {
    const w = world()
    await live(w.x)
    const id = w.x.m.entry('trip')?.session_id as string
    w.flip('sdk')
    expect(await w.runner.notify('trip')).toBe('held') // M at t0: the pane still holds the thread
    await w.x.tick() // the pane is asked to end after its turn
    expect(w.x.m.state('trip')).toBe('stopping')
    for (let s = 0; s < 240; s += 2) {
      w.clock.advance(2_000)
      await settle()
    }
    expect(w.sdk.children.length).toBe(0) // the pane is still in its turn: nothing starts beside it
    expect(w.running()).toBe(1)
    w.x.host().exit(0) // the turn ends and the pane lets go
    await w.x.tick()
    await w.x.tick()
    w.clock.advance(2_000)
    await settle()
    expect(w.sdk.children.length).toBe(1)
    expect(w.plans[0]).toEqual({ sessionId: id, resume: true })
    expect((w.sdk.last().inputs[0] as { message: { content: string } }).message.content).toBe(WORKER_POINTER_TEXT)
    expect(w.running()).toBe(1)
  })

  it('still gives up after SDK_HOLD_S (a pane that never lets go does not hold a message for ever)', async () => {
    const w = world()
    await live(w.x)
    w.flip('sdk')
    expect(await w.runner.notify('trip')).toBe('held')
    for (let s = 0; s <= SDK_HOLD_S + 60; s += 30) {
      w.clock.advance(30_000)
      await settle()
    }
    expect(w.sdk.children.length).toBe(0)
    expect(w.runner.owedIds()).toEqual([]) // given up: Main has had the message since its own deadline
  })
})

describe('R2-1: the runner records its hold while a thread leaves sdk', () => {
  it('stamps sdk_switching_until at the first look after the flip, and the entry (hold with it) is gone when the runner lets go', async () => {
    const w = world()
    w.flip('sdk')
    await w.x.tick()
    await w.runner.notify('trip')
    await settle()
    expect(sdkSwitchingUntil(w.x.home, 'trip')).toBeNull()
    w.flip('cli') // the turn is running
    const t0 = w.clock.now()
    await w.runner.switchOut('trip')
    expect(sdkSwitchingUntil(w.x.home, 'trip')).toBe(t0 + SDK_HOLD_S * 1000)
    w.clock.advance(60_000)
    await w.runner.switchOut('trip') // asked again each tick: the end of the hold does not move
    expect(sdkSwitchingUntil(w.x.home, 'trip')).toBe(t0 + SDK_HOLD_S * 1000)
    w.sdk.last().finishTurn()
    await settle()
    await w.runner.switchOut('trip')
    expect(w.runner.owns('trip')).toBe(false)
    expect(sdkSwitchingUntil(w.x.home, 'trip')).toBeNull()
  })

  it('a flip back to sdk before the turn ends takes the hold away', async () => {
    const w = world()
    w.flip('sdk')
    await w.x.tick()
    await w.runner.notify('trip')
    await settle()
    w.flip('cli')
    await w.runner.switchOut('trip')
    expect(sdkSwitchingUntil(w.x.home, 'trip')).not.toBeNull()
    w.flip('sdk')
    await w.runner.switchOut('trip')
    expect(sdkSwitchingUntil(w.x.home, 'trip')).toBeNull()
  })
})
