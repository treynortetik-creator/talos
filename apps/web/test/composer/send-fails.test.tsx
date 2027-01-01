import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { type Chip, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// A send that fails after the owner left the thread: the words and attachments wait with the failure and come back in the thread's box, whatever else was put there in the meantime.
describe('failed send after leaving', () => {
  afterEach(() => {
    cleanup()
    useComposerStore.setState({ chips: {}, prefill: {}, sendFailure: {} })
  })

  const ref = (id: string) => ({ id, name: `${id}.txt`, mime: 'text/plain', size: 1 }) as never
  const chip = (key: string): Chip => ({ key, name: `${key}.txt`, state: 'ready', ref: ref(key) })
  const storageRefused = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError')

  /** Every send stays in flight until the test fails it, in the order the test chooses. */
  function setup() {
    const client = createFakeClient()
    const rejects: Array<(e: Error) => void> = []
    vi.spyOn(client, 'sendMessage').mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejects.push(reject)
        }),
    )
    const ui = (
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>
    )
    const textbox = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    const failAll = () =>
      act(async () => {
        for (const reject of rejects) reject(storageRefused())
      })
    return { ui, textbox, failAll }
  }
  const send = () => userEvent.click(screen.getByRole('button', { name: 'Send' }))

  describe('a failed send after leaving the thread', () => {
    it('keeps both messages when two sends fail while the owner is away', async () => {
      const { ui, textbox, failAll } = setup()
      const first = render(ui)
      await userEvent.type(textbox(), 'first')
      await send()
      await userEvent.type(textbox(), 'second')
      await send()
      first.unmount()
      await failAll()
      render(ui)
      await waitFor(() => expect(textbox().value).toBe('first\n\nsecond'))
    })

    it('merges the attachments added meanwhile with the ones that were sent', async () => {
      const { ui, textbox, failAll } = setup()
      const first = render(ui)
      act(() => useComposerStore.getState().setChips('general', [chip('sent')]))
      await userEvent.type(textbox(), 'words')
      await send()
      first.unmount()
      act(() => useComposerStore.getState().setChips('general', (c) => [...c, chip('added')]))
      await failAll()
      expect((useComposerStore.getState().chips.general ?? []).map((c) => c.key).sort()).toEqual(['added', 'sent'])
    })
  })
})

// A send that fails gives the sent words back and keeps what the owner typed while it was in flight: both stay in the box.
// The failure is one the real client throws before anything is queued: the outbox write to local storage was refused.
describe('failed send keeps new typing', () => {
  afterEach(cleanup)

  function setup() {
    const client = createFakeClient()
    let fail: (e: Error) => void = () => {}
    vi.spyOn(client, 'sendMessage').mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject
        }),
    )
    render(
      // Its own storage per test: the box saves a draft per thread, and the default store is shared by the whole file.
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    return { box, fail: (e: Error) => fail(e) }
  }

  // What the outbox write throws when the browser refuses to store the signed frame.
  const storageRefused = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError')

  describe('a failed send', () => {
    it('keeps both the sent words and what was typed while it was in flight', async () => {
      const { box, fail } = setup()
      await userEvent.type(box, 'first words')
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      expect(box.value).toBe('')
      await userEvent.type(box, 'newer words')
      fail(storageRefused())
      await screen.findByText("Couldn't send. Your message is still here. Try again.")
      expect(box.value).toBe('first words\n\nnewer words')
    })
  })
})

// Edge cases around a send: chips attached while it is in flight, a typed command that fails locally, and a value written onto an unfocused box with no event.
describe('a silent edit', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  afterEach(() => {
    cleanup()
    useComposerStore.setState({ chips: {} })
  })

  function mount() {
    const client = createFakeClient()
    const send = vi.spyOn(client, 'sendMessage').mockReturnValue(new Promise(() => {}))
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    return { box, send }
  }

  describe('a value written with no event', () => {
    it('on an unfocused box does not come back after Send', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const { box, send } = mount()
      await userEvent.type(box, 'abc')
      box.blur()
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      set?.call(box, 'silent words') // a tool writes the element directly: no event, React still holds 'abc'
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: 'silent words' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450)
      }) // two polls of the focused box
      expect(box.value).toBe('')
      const heard = vi.spyOn(window, 'dispatchEvent') // a key going down reads them before the poll, and wakes the vase
      set?.call(box, 'dictated')
      fireEvent.keyDown(box, { key: 'Shift' }) // any redraw the key causes must already have these words
      expect(heard).toHaveBeenCalledWith(expect.objectContaining({ type: 'input' }))
    })
  })
})

// A reply sent just before the owner leaves the thread: the quote comes back on the next open and the next message goes out as a reply to the same old message.
describe('reply quote left mid send', () => {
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
    act(() =>
      useComposerStore.getState().setReplyTo('general', { id: 'm1', author: 'agent', excerpt: 'Which meeting?' }),
    )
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
})
