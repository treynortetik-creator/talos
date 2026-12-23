// "Reply in thread" on a search result picks the quote while the thread's box is closed (ContextView is on screen). The box that
// then opens must store that quote: a restart otherwise brings back the older stored one, and the answer quotes the wrong message.

import { t } from '@talos-app/testkit'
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
const flush = () => act(async () => {})
async function open(storage: Storage) {
  const client = setup({})
  const view = render(
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  await flush()
  await flush()
  return { client, view }
}
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const pick = (id: string, excerpt: string) =>
  act(() => useComposerStore.getState().setReplyTo('general', { id, author: 'agent', excerpt }))

/** What Send quotes after the app is quit and opened again. */
async function replyAfterRestart(storage: Storage) {
  reset() // the page's memory is gone, the device store stays
  const { client } = await open(storage)
  await waitFor(() => expect(box().value).toBe('Yes, go ahead'))
  const send = vi.spyOn(client, 'sendMessage')
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  return send.mock.calls[0]?.[0]?.replyTo
}

it('the reply picked from a search result replaces the older stored one', async () => {
  const storage = createMemoryStorage()
  const first = await open(storage)
  pick('older', 'Delete the backups?')
  await flush()
  first.view.unmount() // the search result opens in place of the thread
  pick('picked', 'Send the invoice?')
  const second = await open(storage)
  expect(screen.getByTestId('reply-bar').textContent).toContain('Send the invoice?')
  fireEvent.change(box(), { target: { value: 'Yes, go ahead' } })
  await act(() => new Promise((r) => setTimeout(r, t(350))))
  second.view.unmount()
  expect(await replyAfterRestart(storage)).toBe('picked')
})

it('a first reply picked from a search result is still a reply after a restart', async () => {
  const storage = createMemoryStorage()
  pick('picked', 'Send the invoice?')
  const { view } = await open(storage)
  fireEvent.change(box(), { target: { value: 'Yes, go ahead' } })
  await act(() => new Promise((r) => setTimeout(r, t(350))))
  view.unmount()
  expect(await replyAfterRestart(storage)).toBe('picked')
})
