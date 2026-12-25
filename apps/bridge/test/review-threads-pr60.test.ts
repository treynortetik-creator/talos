// Independent review of PR #60 (thread management). Each test drives the real bridge through the FakeRelay with a
// signed config.patch or a real MCP tool call. Tests marked REVIEW-FAIL are expected to fail on 677cf2b.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { approveLatestConfigCard, CARD_RELAY, type Harness, startHarness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

type T = { id: string; name: string; color?: string; topic?: string; icon?: string; archived?: boolean; kind?: string }
const onDisk = () => JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8'))
const thread = (id: string) => onDisk().threads.find((t: T) => t.id === id) as T | undefined
const errFor = async (id: string) =>
  (await h.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })).code
const ackFor = (id: string) => h.relay.expectFrame('ack', (a) => a.ref === id, { direction: 'from_bridge' })
const text = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text

describe('PR60 review: default thread / archive invariants live only in one UI', () => {
  test('REVIEW-FAIL: a signed patch that archives the default thread is refused', async () => {
    h = await startHarness()
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    const cfg = onDisk()
    expect(cfg.default_thread).toBe('general')
    // Settings > Agent still has an "Archived" checkbox with no default guard; an old build has no guard either
    const threads = cfg.threads.map((t: T) => (t.id === cfg.default_thread ? { ...t, archived: true } : t))
    const f = await h.app.sendConfigPatch(cfg.rev, { threads })
    const code = await Promise.race([errFor(f.id), ackFor(f.id).then(() => 'applied')])
    expect(code).not.toBe('applied')
    expect(thread('general')?.archived).toBe(false)
  })

  test('REVIEW-FAIL: archive_thread (agent) refuses the thread the owner made the default', async () => {
    h = await startHarness({ relay: CARD_RELAY })
    await h.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
    expect(text(await h.bridge.callTool('create_thread', { name: 'Builds' }))).toContain('builds')
    await approveLatestConfigCard(h)
    const cfg = onDisk()
    const f = await h.app.sendConfigPatch(cfg.rev, { default_thread: 'builds' })
    await ackFor(f.id)
    expect(onDisk().default_thread).toBe('builds')
    const r = await h.bridge.callTool('archive_thread', { thread_id: 'builds' })
    // the agent must not be able to archive where every unmatched proactive message now lands
    expect(thread('builds')?.archived).toBe(false)
    expect(r.isError).toBe(true)
  })
})
