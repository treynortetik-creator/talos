// Issue 848: a reload kept the caption of a draft but dropped its ready attachment. The chip's upload reference (the media id
// the bridge keeps, never the file's bytes) is stored beside the draft and the chip comes back ready.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const CAPTION = 'Please review the attached notes'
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
const chips = () => screen.queryAllByTestId('chip')

/** Types the caption, attaches notes.txt and waits until the chip is ready. */
async function draftWithReadyFile(storage: Storage, client = setup({})) {
  const view = render(ui(client, storage))
  await flush()
  fireEvent.change(box(), { target: { value: CAPTION } })
  act(() =>
    useComposerStore
      .getState()
      .dropFiles('general', [new File(['meeting notes'], 'notes.txt', { type: 'text/plain' })]),
  )
  await waitFor(() => expect(chips()[0]?.getAttribute('data-state')).toBe('ready'))
  return { view, client }
}
/** A reload: the page's memory is gone, the device store stays. */
async function reload(view: { unmount(): void }, storage: Storage, client = setup({})) {
  view.unmount()
  reset()
  render(ui(client, storage))
  await flush()
  return client
}

describe('reload with a ready attachment', () => {
  it('brings the caption and the ready chip back together', async () => {
    const storage = createMemoryStorage()
    const { view } = await draftWithReadyFile(storage)
    await reload(view, storage)
    await waitFor(() => expect(box().value).toBe(CAPTION))
    await waitFor(() => expect(chips()).toHaveLength(1))
    expect(chips()[0]?.textContent).toContain('notes.txt')
    expect(chips()[0]?.getAttribute('data-state')).toBe('ready')
  })

  it('sends the restored file with the caption', async () => {
    const storage = createMemoryStorage()
    const { view } = await draftWithReadyFile(storage)
    const client = await reload(view, storage)
    await waitFor(() => expect(chips()).toHaveLength(1))
    const send = vi.spyOn(client, 'sendMessage')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    const sent = send.mock.calls[0]?.[0]
    expect(sent?.text).toBe(CAPTION)
    expect(sent?.attachments?.map((a) => a.name)).toEqual(['notes.txt'])
  })

  it('stores the reference only: no bytes of the file', async () => {
    const storage = createMemoryStorage()
    await draftWithReadyFile(storage)
    const all = JSON.stringify(await storage.all('drafts'))
    expect(all).toContain('notes.txt')
    expect(all).not.toContain('meeting notes')
  })

  it('a removed chip does not come back after a reload', async () => {
    const storage = createMemoryStorage()
    const { view } = await draftWithReadyFile(storage)
    fireEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }))
    await flush()
    await reload(view, storage)
    await waitFor(() => expect(box().value).toBe(CAPTION))
    expect(chips()).toHaveLength(0)
  })

  it('a sent file does not come back after a reload', async () => {
    const storage = createMemoryStorage()
    const { view, client } = await draftWithReadyFile(storage)
    const send = vi.spyOn(client, 'sendMessage')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    await flush()
    await reload(view, storage)
    expect(chips()).toHaveLength(0)
  })
})
