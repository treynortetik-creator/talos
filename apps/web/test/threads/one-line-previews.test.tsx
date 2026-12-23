// @vitest-environment jsdom
// A one-line preview of a formatted message (the quote above a reply, the reply bar, the thread's activity, the jump banner)
// reads as words, without heading marks or table bars. A plain message keeps every character.
import type { MessageT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const HOTELS = '### Hotel comparison\n\n| Hotel | Nightly |\n| --- | --- |\n| Alto | 120 |'
const AT = '2026-10-28T15:00:00.000Z'

const msg = (over: Partial<MessageT> = {}): MessageT =>
  ({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: HOTELS,
    format: 'markdown',
    attachments: [],
    via: 'app',
    created_at: AT,
    ...over,
  }) as MessageT

function mount(node: React.ReactNode, stored: MessageT[] = []) {
  const client = setup({})
  client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: stored } }))
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MetaProvider store={createMetaStore()}>{node}</MetaProvider>
      </ClientProvider>
    </StorageProvider>,
  )
}
const view = (m: MessageT) => (
  <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
)

beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
afterEach(cleanup)

describe('one-line previews of a formatted message', () => {
  it('the quote above a reply', () => {
    const parent = msg({ id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U4' })
    mount(view(msg({ text: 'Alto', reply_to: parent.id })), [parent])
    expect(screen.getByTestId('msg-quote').textContent).toBe('Hotel comparison')
  })
})
