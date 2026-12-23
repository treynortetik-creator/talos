// A message carries at most MAX_MESSAGE_ATTACHMENTS files and the relay refuses one with more, so the composer stops at that
// many BEFORE anything uploads, says how many were left out, and Send never carries more.
import { MAX_MESSAGE_ATTACHMENTS } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { type Chip, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { DropZone } from '../../src/features/composer/DropZone.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { MAX_MESSAGE_CHARS } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const MAX = MAX_MESSAGE_ATTACHMENTS
const fits = `Only ${MAX} files fit in one message.`

beforeEach(() => useComposerStore.setState({ chips: {}, replyTo: {}, prefill: {}, dropped: {} }))
afterEach(cleanup)

const files = (n: number, type = 'text/plain') =>
  Array.from({ length: n }, (_, i) => new File(['x'], `f${i}.${type === 'text/plain' ? 'txt' : 'png'}`, { type }))
const readyChip = (i: number): Chip => ({
  key: `k${i}`,
  name: `old${i}.txt`,
  state: 'ready',
  ref: {
    media_id: `md_old${i}`,
    kind: 'file',
    role: 'attachment',
    mime: 'text/plain',
    name: `old${i}.txt`,
    size: 1,
    sha256: '0'.repeat(64),
  },
})
const preload = (n: number) =>
  act(() => useComposerStore.setState({ chips: { general: Array.from({ length: n }, (_, i) => readyChip(i)) } }))

function mount(client = setup({})) {
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <DropZone threadId="general" data-testid="zone">
          <Composer threadId="general" placeholder="Message" />
        </DropZone>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}
const chipCount = () => screen.queryAllByTestId('chip').length
/** Every alert line showing, trimmed (the too-long bar is one too). */
const alerts = () => screen.queryAllByRole('alert').map((a) => (a.textContent ?? '').trim())
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement

describe('the file limit of one message', () => {
  it('picking one past it adds up to the limit, uploads only those, and says how many were left out', async () => {
    const client = mount()
    const up = vi.spyOn(client, 'uploadMedia')
    fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(MAX + 1) } })
    await waitFor(() => expect(alerts()).toContain(`${fits} 1 was not added.`))
    await waitFor(() => expect(chipCount()).toBe(MAX))
    // every file shows before the first upload begins: the uploads are over when each one is ready
    await waitFor(() => expect(screen.getAllByTestId('chip').every((c) => c.dataset.state === 'ready')).toBe(true))
    expect(up).toHaveBeenCalledTimes(MAX)
  })

  it('"Send as a text file" counts too: with the limit reached nothing uploads and the words stay in the box', async () => {
    const client = mount()
    const up = vi.spyOn(client, 'uploadMedia')
    preload(MAX)
    fireEvent.change(box(), { target: { value: 'x'.repeat(MAX_MESSAGE_CHARS + 1) } })
    fireEvent.click(screen.getByTestId('send-as-file'))
    await waitFor(() => expect(alerts()).toContain(`${fits} 1 was not added.`))
    expect(up).not.toHaveBeenCalled()
    expect(box().value.length).toBe(MAX_MESSAGE_CHARS + 1)
    expect(chipCount()).toBe(MAX)
  })

  it('Send never carries more than the limit, whatever put the files there', async () => {
    const client = mount()
    const send = vi.spyOn(client, 'sendMessage')
    preload(MAX + 1) // for instance the files of a failed message taken back with Edit, on top of those already added
    fireEvent.change(box(), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(alerts()).toContain(`${fits} Remove 1 to send.`))
    expect(send).not.toHaveBeenCalled()
    expect(box().value).toBe('hello')
    expect(chipCount()).toBe(MAX + 1)
  })
})
