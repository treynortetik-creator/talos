// The count on a collapsed burst of notices is drawn as "×N" (issue 1530); one notice has no count.
import type { MessageT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const notice = {
  id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
  thread_id: 'general',
  author: 'system',
  kind: 'text',
  text: 'A message failed its security check and was dropped.',
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: '2026-10-28T15:00:00.000Z',
} as MessageT

function mount(repeat?: number) {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={setup({})}>
        <MetaProvider store={createMetaStore()}>
          <MessageView
            message={notice}
            cards={[]}
            inbox={[]}
            onOpenImage={() => {}}
            onOpenItem={() => {}}
            repeat={repeat}
          />
        </MetaProvider>
      </ClientProvider>
    </StorageProvider>,
  )
}

describe('notice burst count', () => {
  it('a burst of 12 draws the text once with ×12', () => {
    mount(12)
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByTestId('notice-repeat').textContent).toBe('×12')
  })

  it('a single notice has no count', () => {
    mount(undefined)
    expect(screen.queryByTestId('notice-repeat')).toBeNull()
  })
})
