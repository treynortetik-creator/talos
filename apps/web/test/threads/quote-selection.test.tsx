// #544: a passage selected inside a message can be quoted: Reply keeps the message id, the excerpt is the passage.
import type { MessageT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const TEXT = 'Alpha beta. Gamma delta. Alpha beta. Epsilon zeta eta theta.'
const msg = (): MessageT =>
  ({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: TEXT,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-10-28T15:00:00.000Z',
  }) as MessageT

function mount(withComposer = true) {
  const client = setup({})
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MetaProvider store={createMetaStore()}>
          <MessageView message={msg()} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
          {withComposer && <Composer threadId="general" placeholder="Message" />}
        </MetaProvider>
      </ClientProvider>
    </StorageProvider>,
  )
}

function select(str: string) {
  const node = screen.getByText(TEXT).firstChild as Node
  vi.stubGlobal('getSelection', () => ({ isCollapsed: false, anchorNode: node, toString: () => str }))
}

describe('quote selection (#544)', () => {
  it('offers Quote selection only when text inside the message is selected', async () => {
    mount()
    fireEvent.click(screen.getByTestId('msg-actions'))
    await screen.findByTestId('msg-reply')
    expect(screen.queryByTestId('msg-quote-selection')).toBeNull()
  })

  it('quotes the selected passage, not the start of the message, and keeps the reply target', async () => {
    mount()
    select('Epsilon zeta eta theta.')
    fireEvent.pointerDown(screen.getByTestId('msg-actions'), { pointerType: 'mouse' })
    fireEvent.click(screen.getByTestId('msg-actions'))
    fireEvent.click(await screen.findByTestId('msg-quote-selection'))
    expect(useComposerStore.getState().replyTo.general).toEqual({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      author: 'agent',
      excerpt: 'Epsilon zeta eta theta.',
    })
    expect(screen.getByTestId('reply-bar').textContent).toContain('Epsilon zeta')
  })

  it('collapses whitespace and bounds a long passage', async () => {
    mount()
    select(`one\n\n two ${'x'.repeat(500)}`)
    fireEvent.pointerDown(screen.getByTestId('msg-actions'), { pointerType: 'mouse' })
    fireEvent.click(screen.getByTestId('msg-actions'))
    fireEvent.click(await screen.findByTestId('msg-quote-selection'))
    const ex = useComposerStore.getState().replyTo.general?.excerpt ?? ''
    expect(ex.startsWith('one two xxx')).toBe(true)
    expect(ex.length).toBeLessThanOrEqual(200)
    expect(ex.endsWith('…')).toBe(true)
  })

  it('dismissing the draft clears the quote', async () => {
    mount()
    select('Gamma delta.')
    fireEvent.pointerDown(screen.getByTestId('msg-actions'), { pointerType: 'touch' })
    fireEvent.click(screen.getByTestId('msg-actions'))
    fireEvent.click(await screen.findByTestId('msg-quote-selection'))
    expect(screen.getByTestId('reply-bar')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /cancel|dismiss|remove|close/i }))
    await waitFor(() => expect(screen.queryByTestId('reply-bar')).toBeNull())
    expect(useComposerStore.getState().replyTo.general).toBeUndefined()
  })
})
