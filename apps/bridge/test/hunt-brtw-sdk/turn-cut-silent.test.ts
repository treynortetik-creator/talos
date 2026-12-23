// A park that waits for the running turn (the governor's, the owner's, a settings change) cuts the turn once the wait limit
// (WORKER_TIMING.turn_wait_cap_s) runs out. The pane engine tells the thread ("...the turn ran past its time limit, so Talos cut it",
// worker-slots.ts waitTurn -> turnCut); the SDK runner must say it too.
import { afterEach, expect, it } from 'bun:test'
import { WORKER_TIMING } from '@talos-app/protocol'
import { flush, rig } from '../sdk-thread/rig.ts'

const rigs: Array<() => void> = []
afterEach(() => {
  for (const f of rigs.splice(0)) f()
})

it.each(['cap', 'owner'] as const)(
  'a %s park that runs out of wait cuts the running turn and tells the thread',
  async (why) => {
    const r = rig()
    rigs.push(() => r.runner.detach())
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    // the agent is busy with a long tool call
    r.sdk.last().say({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make' } }],
      },
    })
    await flush()
    await r.runner.park('trip', why) // waits for the turn
    expect(r.runner.stateOf('trip')).toBe('running')
    r.posts.length = 0
    r.clock.advance(WORKER_TIMING.turn_wait_cap_s * 1000) // the wait limit runs out with the turn still going
    await flush()
    r.clock.advance(10_000)
    await flush()
    // the turn WAS cut: the child was interrupted and closed, the session is parked
    expect(r.sdk.children[0]?.interrupts).toBe(1)
    expect(r.sdk.children[0]?.closed).toBe(true)
    expect(r.runner.stateOf('trip')).toBe('parked')
    // ...and the owner is told why their agent stopped mid-work
    expect(r.posts.map(([, t]) => t)).toEqual([
      expect.stringMatching(/had to stop, and the turn ran past its time limit, so Talos cut it\.$/),
    ])
  },
)
