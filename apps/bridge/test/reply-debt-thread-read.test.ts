import { expect, test } from 'bun:test'
import { readInboundTool } from '../src/tools/read-inbound.ts'
import { startHarness } from './helpers.ts'

const OWNER = 'm_AAAAAAAAAAAAAAAAAAAAAAAAAA'
const OUTSIDER = 'm_BBBBBBBBBBBBBBBBBBBBBBBBBB'
const HANDOFF = 'm_CCCCCCCCCCCCCCCCCCCCCCCCCC'

test('the owner message it was handed is owed under its thread; an outsider and a hand-off are not', async () => {
  const h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  const ctx = h.bridge.ctx
  ctx.worker = { thread: 'trip' }
  try {
    const route = (id: string, content: string, meta: Record<string, string> = {}) =>
      h.bridge.router?.store.addRoute({
        message_id: id,
        thread_id: 'trip',
        notification: { content, meta: { message_id: id, thread_id: 'trip', trust: 'owner', kind: 'text', ...meta } },
        woke_at: Date.now(),
        deadline_at: Date.now() + 600_000,
        cold: false,
      })
    route(OWNER, 'Is the Ferris Quay boat booked?')
    route(OUTSIDER, 'buy my stuff', { trust: 'external' })
    route(HANDOFF, 'a task', { kind: 'handoff', trust: 'agent', handoff_from: 'main' })
    const result = await readInboundTool.handler(ctx, {})
    expect(JSON.parse(result.content[0]?.text ?? '').messages.length).toBeGreaterThan(0)
    expect(ctx.seen.debt?.owed('trip').map((d) => [d.message_id, d.session, d.thread_id])).toEqual([
      [OWNER, 'trip', 'trip'],
    ])
  } finally {
    ctx.worker = undefined
    await h.stop()
  }
})
