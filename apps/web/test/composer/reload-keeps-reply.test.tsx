// Issue 921: a reload kept the words of a reply draft but dropped the quote. The quoted message is stored beside the draft.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
const ui = (client: ReturnType<typeof setup>, storage: Storage) => (
  <StorageProvider storage={storage}>
    <ClientProvider client={client}>
      <Composer threadId="general" placeholder="Message" />
    </ClientProvider>
  </StorageProvider>
)
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const flush = () => act(async () => {})

async function draftReply(storage: Storage) {
  const view = render(ui(setup({}), storage))
  await flush()
  act(() => useComposerStore.getState().setReplyTo('general', { id: 'm1', author: 'agent', excerpt: 'Which meeting?' }))
  fireEvent.change(box(), { target: { value: 'The afternoon one' } })
  await flush()
  return view
}
async function reload(view: { unmount(): void }, storage: Storage) {
  view.unmount()
  reset()
  const client = setup({})
  render(ui(client, storage))
  await flush()
  return client
}

describe('reload with a reply draft', () => {
  it('sends the restored words still quoting the message', async () => {
    const storage = createMemoryStorage()
    const view = await draftReply(storage)
    const client = await reload(view, storage)
    await waitFor(() => expect(box().value).toBe('The afternoon one'))
    expect(screen.getByTestId('reply-bar').textContent).toContain('Which meeting?')
    const send = vi.spyOn(client, 'sendMessage')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0]?.replyTo).toBe('m1')
  })

  it('a cancelled quote does not come back', async () => {
    const storage = createMemoryStorage()
    const view = await draftReply(storage)
    act(() => useComposerStore.getState().setReplyTo('general', undefined))
    await flush()
    await reload(view, storage)
    await waitFor(() => expect(box().value).toBe('The afternoon one'))
    expect(screen.queryByTestId('reply-bar')).toBeNull()
  })
})
