// A thread switched between the pane engine (cli) and the SDK runner (sdk), both ways, with the real lifecycle on its fake panes and the real
// runner on a fake query, sharing one home: at no step do two sessions run for the thread, the session id carries over each way, and a
// message that comes during a switch waits (held, owed) until the other side has let go. Nothing here starts a process or calls a model.
import { afterEach, describe, expect, it } from 'bun:test'
import { WORKER_POINTER_TEXT, WORKER_TIMING } from '@talos-app/protocol'
import { cleanupHomes, live } from '../worker-lifecycle/harness.ts'
import { discardTraces } from '../worker-lifecycle/trace.ts'
import { settle, world } from './switch-world.ts'

afterEach(() => {
  discardTraces()
  cleanupHomes()
})

describe.each([true, false])('the switch both ways, at idle (inherited %s)', (useDefault) => {
  it('cli to sdk: the pane ends first, its session id is handed over, then the SDK starts and resumes it; never two at once', async () => {
    const id = 'bbbbbbbb-0000-4000-8000-000000000002'
    const w = world(useDefault, async () => id)
    await live(w.x)
    expect(w.x.m.entry('trip')?.session_id).not.toBe(id)
    expect(w.running()).toBe(1)
    w.flip('sdk')
    // a message comes during the switch: the pane still holds the thread, so it waits (held, owed), never goes to main
    expect(await w.runner.notify('trip')).toBe('held')
    expect(w.sdk.children.length).toBe(0)
    expect(w.running()).toBe(1)
    await w.x.tick() // the pane is asked to end after its turn
    expect(w.x.m.state('trip')).toBe('stopping')
    w.clock.advance(2_000)
    await settle()
    expect(w.sdk.children.length).toBe(0)
    expect(w.running()).toBe(1)
    w.x.host().exit(0)
    await w.x.tick()
    await w.x.tick()
    expect(w.running()).toBe(0)
    w.clock.advance(2_000)
    await settle()
    // the SDK side starts only now, on the same conversation, and the message that waited goes in once
    expect(w.sdk.children.length).toBe(1)
    expect(w.running()).toBe(1)
    expect(w.plans[0]).toEqual({ sessionId: id, resume: true })
    expect(w.sdk.last().options.resume).toBe(id)
    expect(w.sdk.last().inputs.length).toBe(1)
    expect((w.sdk.last().inputs[0] as { message: { content: string } }).message.content).toBe(WORKER_POINTER_TEXT)
  })

  it('sdk to cli: the SDK session ends first (its entry gone, its id left), then the pane starts and resumes it; never two at once', async () => {
    const w = world(useDefault)
    w.flip('sdk')
    await w.x.tick() // the pane engine has looked: no pane is left from before
    await w.runner.notify('trip')
    await settle()
    w.sdk.last().finishTurn()
    await settle()
    const id = w.runner.entryOf('trip')?.session_id as string
    expect(w.running()).toBe(1)
    w.flip('cli')
    await w.x.tick()
    // a pane start asked for now waits: the SDK side has not let go of the thread
    await w.x.m.start('trip')
    await w.x.tick()
    expect(w.x.hosts.get('trip')?.launches ?? []).toEqual([])
    expect(w.running()).toBe(1)
    await w.runner.switchOut('trip') // the runner's tick does this each pass
    expect(w.sdk.last().closed).toBe(true)
    expect(w.runner.owns('trip')).toBe(false)
    expect(w.running()).toBe(0)
    await w.x.tick()
    await w.x.tick()
    expect(w.x.host().launches.length).toBe(1)
    expect(w.x.plans[0]).toMatchObject({ sessionId: id, resume: true })
    expect(w.running()).toBe(1)
  })

  it('and back again: the same conversation through cli, sdk, cli', async () => {
    const w = world(useDefault)
    await live(w.x)
    const id = w.x.m.entry('trip')?.session_id as string
    w.flip('sdk')
    await w.x.tick()
    w.x.host().exit(0)
    await w.x.tick()
    await w.x.tick()
    await w.runner.notify('trip')
    await settle()
    expect(w.sdk.last().options.resume).toBe(id)
    w.sdk.last().finishTurn()
    await settle()
    w.flip('cli')
    await w.runner.switchOut('trip')
    await w.x.tick()
    await w.x.m.start('trip')
    await w.x.tick()
    expect(w.x.plans.at(-1)).toMatchObject({ sessionId: id, resume: true })
    expect(w.running()).toBe(1)
  })
})

it('a busy pane outlasts the stop limit through three changes of the default', async () => {
  const w = world(true)
  await live(w.x)
  const sid = w.x.m.entry('trip')?.session_id
  if (!sid) throw new Error('the live pane has no session id')
  for (const rt of ['sdk', 'cli', 'sdk'] as const) {
    w.x.host().output = w.x.wall() + 3600_000
    w.flip(rt)
    await w.x.tick(WORKER_TIMING.owner_stop_s + 1)
    expect(w.x.host().signals).toHaveLength(0)
  }
  expect(await w.runner.notify('trip')).toBe('held')
  w.x.host().output = w.x.wall()
  await w.x.tick()
  await w.x.tick(WORKER_TIMING.busy_window_s + 1)
  await w.x.tick()
  expect(w.x.host().signals).toContain('SIGTERM')
  w.x.host().exit(0)
  await w.x.tick()
  await w.x.tick()
  await w.runner.acceptHandoff('trip')
  w.clock.advance(2000)
  await settle()
  expect(w.plans).toEqual([{ sessionId: sid, resume: true }])
  expect(w.sdk.last().inputs).toHaveLength(1)
  expect(w.running()).toBe(1)
  expect(w.x.events().filter((e) => e === 'worker_handed_to_sdk')).toHaveLength(1)
})

it('switching off waits for the SDK result and returns the session id to the pane', async () => {
  const w = world(true)
  w.flip('sdk')
  await w.x.tick()
  await w.runner.notify('trip')
  await settle()
  const sid = w.runner.entryOf('trip')?.session_id
  w.flip('cli')
  await w.runner.switchOut('trip')
  await w.x.tick()
  expect(w.sdk.last().closed).toBe(false)
  expect(w.runner.owns('trip')).toBe(true)
  w.flip('sdk')
  await w.runner.switchOut('trip')
  w.sdk.last().finishTurn()
  await settle()
  expect(w.sdk.last().closed).toBe(false)
  await w.runner.notify('trip')
  w.flip('cli')
  await w.runner.switchOut('trip')
  await w.x.tick()
  await w.x.m.start('trip')
  expect(w.x.plans).toHaveLength(0)
  w.sdk.last().finishTurn()
  await settle()
  await w.runner.switchOut('trip')
  await w.x.tick()
  expect(w.x.plans).toMatchObject([{ sessionId: sid, resume: true }])
  expect(w.running()).toBe(1)
})
