// "Send as a text file" moves a too-long message out of the box into message.txt, and Send is a second press. Until the send
// is accepted the words must not exist only in memory: a reload, a removed chip or a failed upload must not lose them.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { MAX_MESSAGE_CHARS } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
afterEach(cleanup)

const LONG = `${'abcdefghij'.repeat(3200)}k` // 32,001 letters, one over the cap

const ui = (threadId: string, client: ReturnType<typeof setup>, storage: ReturnType<typeof createMemoryStorage>) => (
  <StorageProvider storage={storage}>
    <ClientProvider client={client}>
      <Composer threadId={threadId} placeholder="Message" />
    </ClientProvider>
  </StorageProvider>
)
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
/** Paste the long words, press "Send as a text file", and wait until message.txt is ready and the box is empty. */
async function sendAsFile() {
  fireEvent.change(box(), { target: { value: LONG } })
  expect(LONG.length).toBe(MAX_MESSAGE_CHARS + 1)
  fireEvent.click(screen.getByTestId('send-as-file'))
  await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('ready'))
  await waitFor(() => expect(box().value).toBe(''))
}
/** What a reload does to the composer: the page's memory is gone, the device's storage stays. */
const reload = () => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} })

describe('the words of "Send as a text file"', () => {
  it('come back into the box after a reload before Send', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    const first = render(ui('general', client, storage))
    await sendAsFile()
    first.unmount()
    reload()
    render(ui('general', client, storage))
    await waitFor(() => expect(box().value.length).toBe(32_001))
    expect(box().value).toBe(LONG)
    expect(screen.queryByTestId('chip')).toBeNull()
  })

  it('come back into the box when the owner removes the chip', async () => {
    const client = setup({})
    render(ui('general', client, createMemoryStorage()))
    await sendAsFile()
    fireEvent.click(screen.getByRole('button', { name: 'Remove message.txt' }))
    await waitFor(() => expect(box().value).toBe(LONG))
    expect(screen.queryByTestId('chip')).toBeNull()
  })

  it('are not left behind once the send is accepted', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    const send = vi.spyOn(client, 'sendMessage')
    const first = render(ui('general', client, storage))
    await sendAsFile()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId('chip')).toBeNull())
    await send.mock.results[0]?.value
    first.unmount()
    reload()
    render(ui('general', client, storage))
    await act(async () => {}) // let the stored draft load
    expect(box().value).toBe('')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('stay put through a thread switch: one copy, in the file, not also in the box', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    const view = render(ui('general', client, storage))
    await sendAsFile()
    view.rerender(ui('errands', client, storage))
    await act(async () => {}) // let the stored draft load
    view.rerender(ui('general', client, storage))
    await act(async () => {}) // let the stored draft load
    expect(box().value).toBe('')
    expect(screen.getAllByTestId('chip')).toHaveLength(1)
  })

  it('are still in the box after a failed upload and a reload', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    vi.spyOn(client, 'uploadMedia').mockRejectedValue(new Error('down'))
    const first = render(ui('general', client, storage))
    await act(async () => {}) // the stored draft (none) has loaded: what is typed now is saved on leaving
    fireEvent.change(box(), { target: { value: LONG } })
    fireEvent.click(screen.getByTestId('send-as-file'))
    await waitFor(() => expect(screen.getByTestId('chip').getAttribute('data-state')).toBe('error'))
    first.unmount()
    reload()
    render(ui('general', client, storage))
    await waitFor(() => expect(box().value).toBe(LONG))
  })
})
