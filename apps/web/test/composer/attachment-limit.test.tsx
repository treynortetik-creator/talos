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
    expect(up).toHaveBeenCalledTimes(MAX)
  })

  it('pasting images past it counts the files already there', async () => {
    const client = mount()
    const up = vi.spyOn(client, 'uploadMedia')
    preload(MAX - 1)
    fireEvent.paste(box(), { clipboardData: { files: files(3, 'image/png'), getData: () => '' } })
    await waitFor(() => expect(alerts()).toContain(`${fits} 2 were not added.`))
    expect(up).toHaveBeenCalledTimes(1)
    expect(chipCount()).toBe(MAX)
  })

  it('dropping files past it does the same', async () => {
    const client = mount()
    const up = vi.spyOn(client, 'uploadMedia')
    fireEvent.drop(screen.getByTestId('zone'), {
      dataTransfer: { types: ['Files'], files: files(MAX + 2), items: [], dropEffect: 'none' },
    })
    await waitFor(() => expect(alerts()).toContain(`${fits} 2 were not added.`))
    await waitFor(() => expect(up).toHaveBeenCalledTimes(MAX))
    await waitFor(() => expect(chipCount()).toBe(MAX))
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

  it('exactly the limit sends', async () => {
    const client = mount()
    const send = vi.spyOn(client, 'sendMessage')
    preload(MAX)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0].attachments).toHaveLength(MAX)
  })
})

describe('what the limit says, and where', () => {
  it('the limit line goes when a file is removed', async () => {
    const client = mount()
    fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(MAX + 1) } })
    await waitFor(() => expect(alerts()).toContain(`${fits} 1 was not added.`))
    await waitFor(() => expect(chipCount()).toBe(MAX))
    fireEvent.click(screen.getAllByRole('button', { name: /^Remove / })[0] as HTMLElement)
    await waitFor(() => expect(alerts().some((a) => a.startsWith(fits))).toBe(false))
    void client
  })

  it('the Send line goes when a file is removed', async () => {
    mount()
    preload(MAX + 1)
    fireEvent.change(box(), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(alerts()).toContain(`${fits} Remove 1 to send.`))
    fireEvent.click(screen.getAllByRole('button', { name: /^Remove / })[0] as HTMLElement)
    await waitFor(() => expect(alerts().some((a) => a.startsWith(fits))).toBe(false))
  })

  it('an error of another kind stays when a file is removed', async () => {
    const client = mount()
    vi.spyOn(client, 'sendMessage').mockRejectedValue(new Error('refused'))
    preload(1)
    fireEvent.change(box(), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(alerts().some((a) => a.includes("Couldn't send"))).toBe(true))
    fireEvent.click(screen.getAllByRole('button', { name: /^Remove / })[0] as HTMLElement)
    await act(async () => {})
    expect(alerts().some((a) => a.includes("Couldn't send"))).toBe(true)
  })

  it('a slow attach that runs out of room reports in its own thread only', async () => {
    const client = setup({})
    const pending: ((v: unknown) => void)[] = []
    vi.spyOn(client, 'uploadMedia').mockImplementation(
      () =>
        new Promise((r) => {
          pending.push(r)
        }) as never,
    )
    const at = (t: string) => (
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId={t} placeholder="Message" />
        </ClientProvider>
      </StorageProvider>
    )
    const view = render(at('general'))
    fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(6) } })
    fireEvent.change(screen.getByTestId('pick-files'), { target: { files: files(6) } })
    view.rerender(at('errands'))
    await act(async () => {})
    while (pending.length > 0) {
      const done = pending.shift() as (v: unknown) => void
      await act(async () => done(readyChip(0).ref))
    }
    expect(alerts().filter((a) => a.startsWith(fits))).toEqual([])
    expect(useComposerStore.getState().chips.general?.length).toBe(MAX)
  })

  it('a notice for the thread (a screenshot that did not fit) shows in its composer, once', async () => {
    mount()
    act(() => useComposerStore.getState().setNotice('general', `${fits} 1 was not added.`))
    await waitFor(() => expect(alerts()).toContain(`${fits} 1 was not added.`))
    expect(useComposerStore.getState().notices.general).toBeUndefined()
  })
})
