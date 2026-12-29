import { afterEach, expect, test } from 'bun:test'
import type { loadExampleConfig } from '@talos-app/testkit'
import { approveLatestConfigCard, CARD_RELAY, type Harness, startHarness } from './helpers.ts'

// Thread ids that every object already has (`constructor`) are not made any more, but one that was stored
// before the rule must keep working: the bridge starts, config.sync carries it, the owner can edit and archive it.
let h: Harness
afterEach(async () => h?.stop())

const at = '2026-10-28T15:00:00.000Z'
const thread = (id: string, order = 9) => ({
  id,
  name: id,
  kind: 'agent' as const,
  order,
  notify: 'all' as const,
  archived: false,
  created_at: at,
})
const withStored = (c: ReturnType<typeof loadExampleConfig>) => ({
  ...c,
  threads: [...c.threads, thread('constructor')],
})
const text = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('')

test('a stored constructor thread still syncs and can be archived', async () => {
  h = await startHarness({ config: withStored, relay: CARD_RELAY })
  const sync = await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
  expect(sync.config.threads.map((t) => t.id)).toContain('constructor')
  const listed = JSON.parse(text(await h.bridge.callTool('list_threads', {})))
  expect(listed.threads.map((t: { id: string }) => t.id)).toContain('constructor')
  expect((await h.bridge.callTool('archive_thread', { thread_id: 'constructor' })).isError).toBeFalsy()
  await approveLatestConfigCard(h)
  expect(h.bridge.ctx.config.thread('constructor')?.archived).toBe(true)
})

test('new threads cannot reuse a built-in object key', async () => {
  h = await startHarness({ relay: CARD_RELAY })
  const r = await h.bridge.callTool('create_thread', { name: 'x', id: 'constructor' })
  expect(r.isError).toBe(true)
  expect(text(r)).toContain('constructor')
  expect(text(await h.bridge.callTool('create_thread', { name: 'Constructor' }))).toContain('constructor_thread')
})
