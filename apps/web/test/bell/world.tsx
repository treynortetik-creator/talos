// A small world for the bell's tests: General, two threads, one archived, one waiting with no card.
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

export const NOW = Date.now()
export const at = (min: number) => new Date(NOW - min * 60_000).toISOString()

export function world(cards = [] as ReturnType<typeof makeCard>[]): FakeClient {
  const client = setup({ cards })
  client.store.setState((s) => {
    const general = s.threads.find((t) => t.id === 'general')
    if (!general) throw new Error('the fake has no general thread')
    const extra = (id: string, name: string) => ({ ...general, id, name, archived: false, order: 90 })
    return {
      ...s,
      threads: [
        ...s.threads.filter((t) => !['trip', 'bills'].includes(t.id)),
        extra('trip', 'Trip'),
        extra('bills', 'Bills'),
      ],
      statuses: { bills: { thread_id: 'bills', state: 'needs_you', label: 'Which month?', since: at(60) } },
      unread: {},
      workers: undefined,
      connection: 'online',
      presence: { ...s.presence, bridge_online: true },
    }
  })
  return client
}

export const card = (over: Record<string, unknown> = {}) =>
  makeCard({ thread_id: 'trip', created_at: at(10), expires_at: '2099-01-01T00:00:00.000Z', ...over })

export const approved = (min: number) => ({
  action: 'primary' as const,
  at: at(min),
  edited: false,
  payload_hash: `sha256:${'0'.repeat(64)}`,
})
