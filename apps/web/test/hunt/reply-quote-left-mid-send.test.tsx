// A reply sent just before the owner leaves the thread: the quote comes back on the next open and the next message
// goes out as a reply to the same old message.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const reset = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {}, sendFailure: {} })
beforeEach(reset)
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const ui = (client: ReturnType<typeof setup>, storage: Storage, threadId: string) => (
  <StorageProvider storage={storage}>
    <ClientProvider client={client}>
      <Composer threadId={threadId} placeholder="Message" />
    </ClientProvider>
  </StorageProvider>
)
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const flush = () => act(async () => {})

it('does not bring back the quote of a reply that was sent while the owner switched threads', async () => {
  const storage = createMemoryStorage()
  const client = setup({})
  const view = render(ui(client, storage, 'general'))
  await flush()
  act(() => useComposerStore.getState().setReplyTo('general', { id: 'm1', author: 'agent', excerpt: 'Which meeting?' }))
  fireEvent.change(box(), { target: { value: 'The afternoon one' } })
  await flush()
  const answer = Promise.withResolvers<{ state: 'sent' }>()
  const send = vi.spyOn(client, 'sendMessage').mockImplementation(() => answer.promise as never)
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send.mock.calls[0]?.[0]?.replyTo).toBe('m1')
  // The owner moves to another thread while the send is answered.
  view.rerender(ui(client, storage, 'other'))
  await flush()
  await act(async () => answer.resolve({ state: 'sent' }))
  await flush()
  // Back to the thread: the box should be a fresh message, not another reply to m1.
  view.rerender(ui(client, storage, 'general'))
  await flush()
  await flush()
  expect(screen.queryByTestId('reply-bar')).toBeNull() // fails: the old quote is back
  send.mockImplementation(async () => ({ state: 'sent' }) as never)
  fireEvent.change(box(), { target: { value: 'Unrelated new question' } })
  await flush()
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(send.mock.calls[1]?.[0]?.replyTo).toBeUndefined()
})
