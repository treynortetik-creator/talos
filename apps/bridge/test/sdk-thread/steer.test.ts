// An owner message that arrives while a turn runs is steered into it (src/sdk-thread/steer.ts): a priority user message with a uuid.
// Claude names the uuid in a result's user_message_uuids when the turn folded it in. A steer the turn did not fold in is run by the CLI
// as its own turn after the result, so that result is held: the message is delivered once, never twice and never lost.
// The runner is the real one on the testkit's fake query (which runs an unfolded priority message as its own next turn, as the CLI does).
import { afterEach, describe, expect, it } from 'bun:test'
import { WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { startCanUseTool } from '@talos-app/testkit'
import type { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'

import { flush, rig, SID } from './rig.ts'

const runners: SdkThreadRunner[] = []
afterEach(() => {
  for (const runner of runners.splice(0)) runner.detach()
})
async function running() {
  const r = rig()
  runners.push(r.runner)
  await r.wake()
  return r
}
describe('a message during a turn is steered in', () => {
  it('a message that came after the steer was taken is not cleared by it: exactly one pointer follows (R1-1)', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    const uuid = r.sent()[1]?.uuid as string
    r.sdk.last().fold(uuid) // the turn took the steer in
    await r.runner.notify('trip') // a second message, while the steer is in flight
    expect(r.sent().length).toBe(2)
    r.sdk.last().finishTurn() // the result names the uuid
    await flush()
    expect(r.sent().length).toBe(3)
    expect(r.sent()[2]?.priority).toBeUndefined() // a plain pointer, not a steer
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn()
    await flush()
    expect(r.sent().length).toBe(3)
    expect(r.store.map.get('trip')?.owed).toBe(false)
    expect(r.runner.stateOf('trip')).toBe('idle')
  })
})

describe('a steer the turn did not fold in', () => {
  it('a steer the CLI drops unread (a cancelled lifecycle frame) ends the hold: the pointer goes in once', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    const uuid = r.sent()[1]?.uuid as string
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().say({ type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled', session_id: SID(1) })
    await flush()
    expect(r.sent().map((m) => m.priority)).toEqual([undefined, 'next', undefined])
    expect(r.sent()[1]?.uuid).toBe(uuid)
    expect(r.store.map.get('trip')?.owed).toBe(false)
    r.sdk.last().say({ type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled', session_id: SID(1) })
    await flush()
    expect(r.sent().length).toBe(3)
  })

  it.each([
    { subtype: 'success', is_error: true },
    { subtype: 'success', terminal_reason: 'aborted_streaming' },
    { subtype: 'error_during_execution', errors: ['cancelled'] },
  ])('releases a pending steer on a non-completed result %j', async (status) => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().say({ type: 'result', user_message_uuids: [r.sent()[0]?.uuid], ...status })
    await flush()
    // The old query can still have the steer queued. Deliver the unread message once in its successor.
    r.clock.advance(1)
    await flush()
    expect(r.sdk.children[0]?.closed).toBe(true)
    expect(r.sent(0)).toHaveLength(2)
    expect(r.sent(1).map((m) => m.message.content)).toEqual([WORKER_POINTER_TEXT])
  })

  const toolUse = (id = 't1') => ({
    type: 'assistant',
    session_id: SID(1),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] },
  })
  const held = async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    return r
  }

  it('a tool approval open in the steer’s own turn is not cut by the bound', async () => {
    const r = await held()
    r.sdk.last().say(toolUse())
    await flush()
    const f = r.sdk.last().canUseTool as never
    const ask = startCanUseTool(f, 'Bash', {}, { toolUseID: 't1' })
    await flush()
    expect(r.runner.asksOf('trip')?.pending().length).toBe(1)
    r.clock.advance(30 * 60_000)
    await flush()
    expect(r.sdk.last().closed).toBe(false)
    expect(r.runner.asksOf('trip')?.pending().length).toBe(1)
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn()
    await flush()
    await ask.answer // withdrawn by the turn's end
    expect(r.sent().length).toBe(2)
  })

  it('a steer is no longer owed once its tool runs', async () => {
    const r = await held()
    r.sdk.last().say(toolUse())
    await flush()
    expect(r.store.map.get('trip')?.owed).toBe(false)
  })
  it('is delivered once after the child crashes while the result is held', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().exit(1)
    await flush()
    r.clock.advance(60_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(r.sent(1).length).toBe(1)
    expect(r.sent(0).length).toBe(2)
  })
})
