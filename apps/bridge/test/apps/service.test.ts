import { afterEach, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { type AppsHarness, mkApps, THREAD } from './harness.ts'

const live: AppsHarness[] = []
afterEach(async () => {
  while (live.length) await live.pop()?.h.stop()
})
const boot = async (o: Parameters<typeof mkApps>[0] = {}) => {
  const a = await mkApps(o)
  live.push(a)
  return a
}

it.each(['primary', 'kill'] as const)('show a capture only with consent (%s)', async (action) => {
  const a = await boot({ fx: { show: 'ask' } })
  a.hook('post-tool-use', {
    tool_name: 'mcp__probe__show_widget',
    tool_input: {},
    tool_use_id: 'toolu_a',
    tool_response: '{"x":1}',
  })
  await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_a' })
  const { card } = await a.h.relay.expectFrame('card.create', (f) => f.card.kind === 'app_action', {
    direction: 'from_bridge',
  })
  expect(a.svc.store.activeViews()).toEqual([])
  await a.resolve(card, action)
  await a.h.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'done', {
    direction: 'from_bridge',
  })
  if (action === 'primary') {
    await a.h.relay.expectFrame('reply', (f) => f.message.kind === 'app', { direction: 'from_bridge' })
  } else {
    await a.waitFor(() => !existsSync(join(a.fx.P.captures, 'toolu_a.json')), 2000, 'capture deleted')
    expect(a.svc.store.activeViews()).toEqual([])
  }
})
