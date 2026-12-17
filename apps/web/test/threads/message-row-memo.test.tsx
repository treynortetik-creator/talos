// A long thread must not re-render every row when one arrives: MessageView is memoized and Timeline hands each row stable props.
// Idea: T3 Code MessagesTimeline row memoization (MIT, (c) 2026 T3 Tools Inc., e783df70).
import type { MessageT } from '@talos-app/protocol'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// `useAgentName` runs once per MessageView render, so its call count is the number of row renders.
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

import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const row = (i: number): MessageT =>
  ({
    id: `m_${String(i).padStart(26, '0')}`,
    thread_id: 'general',
    author: 'system',
    kind: 'text',
    text: `notice ${i}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-10-28T15:00:00.000Z',
  }) as MessageT

const noop = () => {}
const NONE: never[] = []

describe('message row memo', () => {
  it('adding one message to a 500-row thread renders one new row, not 501', () => {
    const rows = Array.from({ length: 500 }, (_, i) => row(i))
    const client = setup({})
    const storage = createMemoryStorage()
    const meta = createMetaStore()
    const tree = (list: MessageT[]) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <MetaProvider store={meta}>
            {list.map((m) => (
              <MessageView key={m.id} message={m} cards={NONE} inbox={NONE} onOpenImage={noop} onOpenItem={noop} />
            ))}
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>
    )
    const { rerender } = render(tree(rows))
    expect(renders.count).toBeGreaterThanOrEqual(500)
    renders.count = 0
    rerender(tree([...rows, row(500)]))
    expect(renders.count).toBe(1)
  })
})
