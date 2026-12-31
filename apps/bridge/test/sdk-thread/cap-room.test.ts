import { expect, it } from 'bun:test'
import { keepLiveFor } from '../../src/sdk-thread/cap-room.ts'
import { busyLine } from '../../src/supervisor/bg-work.ts'
import { flush, rig, THREAD } from './rig.ts'

const ids = ['a', 'b', 'c']
const threads = () => ids.map((id) => ({ ...THREAD, id, cwd: `/nohome/${id}`, idleParkMin: 30 }))
async function atCap(maxLive: number) {
  const r = rig({}, undefined, {}, { threads, maxLive: () => maxLive })
  const wake = (id: string) => r.runner.notify(id)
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

it('only excess quiet sessions on smaller Macs rest, oldest first, leaving an unanswered card alone', async () => {
  let gb = 24
  let waiting = ''
  const opts = { threads, keepLive: () => keepLiveFor(gb * 2 ** 30), holdsOpen: (id: string) => id === waiting }
  const r = rig({}, undefined, {}, opts)
  for (const id of ids) {
    await r.runner.notify(id)
    await r.finish()
    await r.sleep(60_000)
  }
  const trim = async (size: number, card = '') => {
    gb = size
    waiting = card
    await r.runner.trimIdle(() => true)
    return ids.filter((id) => r.runner.stateOf(id) === 'idle')
  }
  expect(await trim(24)).toEqual(['a', 'b', 'c'])
  expect(await trim(16)).toEqual(['b', 'c'])
  expect(await trim(8, 'b')).toEqual(['b', 'c'])
  const { permission } = (r.runner as unknown as { recs: Map<string, { permission?: { chosen?: string } }> }).recs.get(
    'b',
  )!
  permission!.chosen = 'default' // the owner's Ask me for this chat
  expect(await trim(8)).toEqual(['b', 'c'])
  delete permission!.chosen
  expect(await trim(8)).toEqual(['c'])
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
