import { describe, expect, it } from 'bun:test'
import * as nap from '../../src/sdk-thread/sleep-compact.ts'
import { flush, rig as plain, THREAD } from './rig.ts'

it('a background task holds the session awake until it finishes', async () => {
  const r = plain()
  await r.wake()
  const tasks = async (ids: string[]) => {
    r.sdk
      .last()
      .say({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((task_id) => ({ task_id })) } as never)
    await flush()
  }
  await tasks(['t1'])
  await r.finish()
  await r.sleep()
  expect(r.state()).toBe('idle')
  await tasks([])
  await r.sleep()
  expect(r.state()).toBe('parked')
})
describe('a long thread is compacted on its way to sleep (sleep-compact.ts)', () => {
  const empty = '/nonexistent/nap'
  it('at the park it compacts in silence, and a message that comes meanwhile is taken by a new session', async () => {
    const r = plain({}, () => ({ ...THREAD, cwd: empty }), { env: { HOME: empty } })
    await r.toSleep()
    expect(r.sent().at(-1)?.message.content).toBe(nap.SLEEP_COMPACT_LINE)
    expect(r.state()).toBe('idle') // no turn: the app shows nothing
    await r.wake()
    expect([r.sdk.children.length, r.pointers().length]).toEqual([2, 2])
  })
})

it('a cut turn with background work: a newer message starts none of it again, the owner’s Go on may', async () => {
  for (const goOn of [false, true]) {
    const x = plain()
    await x.wake()
    const tasks = [{ task_id: 't1', task_type: 'local_bash', description: 'sort the photos' }]
    x.sdk.last().say({ type: 'system', subtype: 'background_tasks_changed', tasks } as never)
    const content = [{ type: 'tool_use', id: 'u', name: 'Bash', input: {} }]
    x.sdk.last().say({ type: 'assistant', message: { content } } as never)
    await flush()
    x.runner.detach()
    const next = plain({}, () => THREAD, {}, { goneOn: () => goOn })
    for (const [id, saved] of x.store.map) next.store.map.set(id, structuredClone(saved))
    await next.runner.restore()
    await next.wake()
    const said = next.sent().map((m) => /Resume or start again|Start none of it again/.exec(m.message.content)?.[0])
    expect(said).toEqual([goOn ? 'Resume or start again' : 'Start none of it again'])
  }
})
