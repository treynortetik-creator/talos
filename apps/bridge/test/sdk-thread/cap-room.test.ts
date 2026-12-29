import { expect, it } from 'bun:test'
import { busyLine } from '../../src/supervisor/bg-work.ts'
import { flush, rig, THREAD } from './rig.ts'

async function atCap(maxLive: number) {
  const threads = ['a', 'b', 'c'].map((id) => ({ ...THREAD, id, cwd: `/nohome/alex/${id}`, idleParkMin: 30 }))
  const r = rig({}, undefined, {}, { threads: () => threads, maxLive: () => maxLive })
  const wake = async (id: string) => {
    const result = await r.runner.notify(id)
    await flush()
    return result
  }
  const working = async () => {
    r.sdk.last().say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent' }] } as never)
    await flush()
    await r.finish()
  }
  await wake('a')
  const a = r.sdk.last()
  await working()
  return { ...r, a, wake, working }
}

it('two threads with background agents do not park each other: the new start goes over the limit, and says so once', async () => {
  const r = await atCap(1)
  expect(await r.wake('b')).toBe('started')
  expect(r.runner.stateOf('a')).toBe('idle')
  expect(r.runner.stateOf('b')).toBe('running')
  expect(r.audits.map(([event]) => event)).toContain('sdk_start_over_limit')
  expect(r.posts.filter(([id]) => id === 'b')).toEqual([['b', busyLine]])
  await r.working()
  expect(await r.wake('a')).toBe('delivered')
  expect(r.runner.stateOf('b')).toBe('idle')
})

it('the session is kept for a moment, though it was quiet the longest', async () => {
  const r = await atCap(2)
  await r.sleep(20 * 60_000)
  await r.wake('b')
  await r.finish()
  await r.sleep(6 * 60_000)
  r.a.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] } as never)
  await flush()
  await r.wake('c')
  expect(r.runner.stateOf('a')).toBe('idle')
  expect(r.runner.stateOf('b')).toBe('parked')
  r.a.say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } } as never)
  await flush()
  expect(r.runner.stateOf('a')).toBe('running')
})
