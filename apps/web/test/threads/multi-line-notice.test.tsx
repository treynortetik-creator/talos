// A slash answer with several lines (`/mcp`: one server per line, #1693) keeps its lines in the thread, and the one-line note above
// the composer does not repeat the whole list.
import type { MessageT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { NoteLine } from '../../src/features/composer/ComposerNotices.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const text = 'echo-test: connected\nclaude.ai Gmail: needs-auth\ntalos-app: connected'
const notice = {
  id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
  thread_id: 'general',
  author: 'system',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: '2026-10-28T15:00:00.000Z',
} as MessageT

describe('a multi-line answer', () => {
  it('keeps its line breaks in the thread', () => {
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <MetaProvider store={createMetaStore()}>
            <MessageView message={notice} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
    const row = screen.getByText(/echo-test: connected/)
    expect(row.className).toMatch(/whitespace-pre-line|whitespace-pre-wrap/)
    expect(row.textContent).toBe(text)
  })

  it('is cut to its first line in the note above the composer', () => {
    render(<NoteLine note={{ kind: 'info', text } as never} />)
    const note = screen.getByTestId('composer-note')
    expect(note.textContent).toContain('echo-test: connected')
    expect(note.textContent).not.toContain('talos-app: connected')
  })
})
