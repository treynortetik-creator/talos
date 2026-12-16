// Only an agent's reply draws Mermaid fences as diagrams; what the owner typed stays code.
import type { MessageT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:diagram')
  URL.revokeObjectURL = vi.fn()
})
afterEach(cleanup)

const text = '```mermaid\nflowchart LR\n  A --> B\n```'
const row = (author: 'agent' | 'owner'): MessageT =>
  ({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
    thread_id: 'general',
    author,
    kind: 'text',
    text,
    format: 'markdown',
    attachments: [],
    via: 'app',
    created_at: '2030-01-02T15:00:00.000Z',
  }) as MessageT

function mount(m: MessageT) {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={setup({})}>
        <MetaProvider store={createMetaStore()}>
          <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
        </MetaProvider>
      </ClientProvider>
    </StorageProvider>,
  )
}

describe('Mermaid in a message', () => {
  it('is drawn for an agent reply', async () => {
    mount(row('agent'))
    expect(await screen.findByRole('button', { name: 'Expand diagram' })).toBeTruthy()
  })

  it('stays code for an owner message', async () => {
    mount(row('owner'))
    expect(document.querySelector('pre code')?.textContent).toContain('flowchart LR')
    await new Promise((r) => setTimeout(r, t(50)))
    expect(screen.queryByRole('button', { name: 'Expand diagram' })).toBeNull()
  })
})
