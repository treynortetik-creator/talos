import { fakeClock } from '@talos-app/testkit'
import { describe, expect, it } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { holdForSummary, QuietSummary, readQuietHeld } from '../../src/core/quiet-summary.ts'

function fakeStore(unread: Record<string, number>) {
  const state = new Map<string, string>()
  return {
    getState: (k: string) => state.get(k) ?? null,
    setState: (k: string, v: string) => void state.set(k, v),
    deleteState: (k: string) => void state.delete(k),
    unreadByThread: () => unread,
    openCards: () => [],
  } as never
}
const log = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this
  },
} as never

describe('quiet summary: needs-you-only thread', () => {
  it('a turn that ended waiting on the owner in a needs-you-only thread is told when the window ends', async () => {
    const cfg = {
      ...DEFAULT_AGENT_CONFIG,
      timezone: 'UTC',
      quiet_window: { start: '22:00', end: '06:00' },
      threads: [
        ...DEFAULT_AGENT_CONFIG.threads,
        { id: 'ops', name: 'Ops', kind: 'agent' as const, notify: 'needs_you' as const },
      ],
    } as typeof DEFAULT_AGENT_CONFIG
    const store = fakeStore({ ops: 1 })
    holdForSummary(store, { template: 'reply', thread_id: 'ops', outcome: 'needs_you' }, cfg)
    expect(readQuietHeld(store).replies).toBe(1)
    const sent: unknown[] = []
    const clock = fakeClock('2026-10-30T07:00:00Z')
    const qs = new QuietSummary({
      store,
      clock,
      log,
      config: () => cfg,
      push: {
        async notifyCounted(i) {
          sent.push(i)
          return { sent: 1, ok: 1, native: { sent: 0, ok: 0 } }
        },
      },
    })
    ;(qs as unknown as { stopped: boolean }).stopped = false
    await qs.tick()
    expect(sent).toEqual([expect.objectContaining({ template: 'quiet_summary', replies: 1 })])
  })
})
