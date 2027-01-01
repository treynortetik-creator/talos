// The owner's Stop on an SDK thread, runner half (issue 249; the hub half is test/sdk-stop-hub.test.ts).
import { describe, expect, it } from 'bun:test'
import { fakeSdkQuery } from '@talos-app/testkit'
import { LATE_STOP_LINE, NOT_GOING_ON_LINE, OWNER_STOP_LINE, ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import { SLASH_WORDS } from '../../src/sdk-thread/slash.ts'
import { writeStop } from '../../src/worker/files.ts'
import { flush, records, wired } from './rig.ts'

async function rig(o: Parameters<typeof fakeSdkQuery>[0] = {}) {
  const sdk = fakeSdkQuery(o)
  const { home, clock, posts, w } = wired(sdk)
  await w.runner.restore()
  // a pointer wake starts the session and its turn begins
  await w.runner.notify('trip')
  await flush()
  const turn = () => w.runner.entryOf('trip')?.turn_started_at ?? ''
  const stop = (over: { at?: string; by?: 'owner' | 'main'; turn?: string } = {}) =>
    writeStop(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: over.at ?? clock.iso(),
      reason: 'control',
      action: 'command',
      text: ownerStopWake(over.turn ?? turn()),
      by: over.by ?? 'owner',
    })
  return { home, clock, sdk, w, posts, stop, turn }
}

describe('the owner’s stop wake on the runner’s tick', () => {
  it('delivers a message after the pending steer once even when Stop cancels the steer', async () => {
    const x = await rig()
    await x.w.runner.notify('trip')
    await x.w.runner.notify('trip')
    x.stop()
    await x.w.tick()
    await flush()
    x.clock.advance(1)
    await flush()
    expect(x.sdk.children).toHaveLength(2)
    expect(x.sdk.last().inputs).toHaveLength(1)
  })

  it('a stop that is stale is not carried out and the owner is told; one not from the owner is dropped silently', async () => {
    const x = await rig()
    x.posts.length = 0
    x.stop({ at: new Date(x.clock.now() - 6 * 60_000).toISOString() })
    await x.w.tick()
    await flush()
    expect(x.posts).toEqual([['trip', SLASH_WORDS.stale]])
    x.posts.length = 0
    x.stop({ by: 'main' })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.posts).toEqual([])
    expect(x.w.runner.stateOf('trip')).toBe('running')
  })

  it('a stop for the first turn taken after a second turn began does not touch the second', async () => {
    const x = await rig()
    const t1 = x.turn()
    x.sdk.last().finishTurn()
    await flush()
    x.clock.advance(60_000)
    await x.w.runner.notify('trip')
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.turn()).not.toBe(t1)
    x.posts.length = 0
    x.stop({ turn: t1 })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.posts).toEqual([['trip', LATE_STOP_LINE]])
  })

  it('a stop for a turn that Talos cut ends what goes on with it or runs its message again, or keeps that from starting', async () => {
    for (const how of ['run, tool', 'park, tool', 'run', 'run, new', 'park', 'park, new']) {
      const [state, called, newer] = [
        how.startsWith('run') ? 'running' : 'parked',
        how.includes('tool'),
        how.includes('new'),
      ]
      const x = await rig()
      const { route, waiting } = records(x.home)
      await x.w.tick() // the first pass starts what a restart left, and takes no Stop
      const turn = x.turn()
      const read = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read' }] } }
      if (called) x.sdk.last().say(read as never)
      route('m_own', 'text', Date.parse(turn))
      route('m_tap', 'card_action', Date.parse(turn)) // a Stop does not retire a tap: it waits on, and must not run the stopped work again
      if (newer) route('m_newer', 'text', Date.parse(turn) + 1)
      await flush()
      x.sdk.last().exit(1)
      await flush()
      if (state === 'running') x.clock.advance(60_000)
      await flush()
      expect(x.w.runner.stateOf('trip')).toBe(state as never)
      x.posts.length = 0
      x.stop({ turn })
      await x.w.tick()
      await flush()
      x.clock.advance(60_000)
      await flush()
      expect(x.sdk.last().interrupts).toBe(state === 'running' ? 1 : 0)
      expect(x.sdk.children).toHaveLength(state === 'running' || newer ? 2 : 1)
      expect(x.sdk.last().inputs).toHaveLength(how === 'run, new' ? 2 : 1) // the newer message still runs
      if (!called) expect(waiting()).toEqual(newer ? ['m_tap', 'm_newer'] : ['m_tap'])
      expect(x.posts[0]).toEqual(['trip', state === 'running' ? OWNER_STOP_LINE : NOT_GOING_ON_LINE])
    }
  })
})
