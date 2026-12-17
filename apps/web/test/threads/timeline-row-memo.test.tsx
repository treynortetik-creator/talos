// Appending one message to a long thread renders about one row, not every row: Timeline must hand rows stable props.
// Idea: T3 Code MessagesTimeline row memoization (MIT, (c) 2026 T3 Tools Inc., e783df70).
import type { MessageT } from '@talos-app/protocol'
import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

const renders = vi.hoisted(() => ({ count: 0 }))
vi.mock('../../src/features/threads/useThreads.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/threads/useThreads.ts')>()
  return {
    ...real,
    useAgentName: () => {
      renders.count++
      return real.useAgentName()
    },
  }
})

import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const msg = (i: number): MessageT => ({
  id: `m_${i}`,
  thread_id: 'a',
  author: 'agent',
  kind: 'text',
  text: `message ${i}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq: i + 1,
  created_at: new Date(Date.UTC(2026, 11, 11) + i * 60_000).toISOString(),
})

it('appending one message to a 200-row thread renders a handful of rows, not all of them', async () => {
  const client = setup({})
  client.loadHistory = vi.fn(async () => ({ hasMore: false }))
  const first = Array.from({ length: 200 }, (_, i) => msg(i))
  client.store.setState((s) => ({ ...s, messages: { ...s.messages, a: first }, readySeq: 1, connection: 'online' }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <Timeline threadId="a" scrollRef={{ current: null }} onOpenItem={vi.fn()} />
      </MemoryRouter>
    </ClientProvider>,
  )
  renders.count = 0
  await act(async () => {
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, a: [...first, msg(200)] } }))
  })
  expect(renders.count).toBeGreaterThan(0)
  expect(renders.count).toBeLessThanOrEqual(10)
})
