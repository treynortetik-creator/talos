import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

describe('a thread id stored before the rule', () => {
  test('the bridge starts on it, syncs it, and the agent can use and archive it', async () => {
    h = await startHarness({ config: withStored, relay: CARD_RELAY })
    const sync = await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    expect(sync.config.threads.map((t) => t.id)).toContain('constructor')
    const listed = JSON.parse(text(await h.bridge.callTool('list_threads', {})))
    expect(listed.threads.map((t: { id: string }) => t.id)).toContain('constructor')
    expect((await h.bridge.callTool('archive_thread', { thread_id: 'constructor' })).isError).toBeFalsy()
    await approveLatestConfigCard(h)
    expect(h.bridge.ctx.config.thread('constructor')?.archived).toBe(true)
  })
})

describe('a NEW thread id that is an inherited name', () => {
  test('a config.patch from the app that adds one is refused and changes nothing', async () => {
    h = await startHarness()
    const cfg = JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8'))
    const f = await h.app.sendConfigPatch(0, { threads: [...cfg.threads, thread('constructor')] })
    const err = await h.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })
    expect(err.code).toBe('bad_frame')
    expect(err.message).toContain('constructor')
    expect(JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8')).rev).toBe(0)
  })

  test('create_thread with an explicit id refuses it, and a name that slugs to one to <name>_thread', async () => {
    h = await startHarness({ relay: CARD_RELAY })
    const r = await h.bridge.callTool('create_thread', { name: 'x', id: 'constructor' })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('constructor')
    expect(text(await h.bridge.callTool('create_thread', { name: 'Constructor' }))).toContain('constructor_thread')
  })
})
