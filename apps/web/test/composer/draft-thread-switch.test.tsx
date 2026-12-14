// The box's text belongs to one thread: changing threadId without an unmount (as a card route to a card of another
// thread does) neither carries thread A's words into thread B nor saves them under B.
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, prefillComposer, saveDraft } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('composer draft across a thread change', () => {
  it.each(['alp', ''])('keeps the whole draft when typing after %j and switching in the same tick', async (prefix) => {
    const storage = createMemoryStorage()
    const client = setup({})
    const ui = (id: string) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer key={id} threadId={id} />
        </ClientProvider>
      </StorageProvider>
    )
    const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
    const { rerender } = render(ui('thread-a'))
    await act(async () => {})
    if (prefix) fireEvent.change(box(), { target: { value: prefix } })
    act(() => {
      box().value = 'alpha beta gamma delta'
      fireEvent.input(box())
      rerender(ui('thread-b')) // ThreadScreen keys the view by thread, unmounting the old box
    })
    expect(await loadDraft(storage, 'thread-a')).toBe('alpha beta gamma delta')
    expect(box().value).toBe('')
    await act(async () => rerender(ui('thread-a')))
    expect(box().value).toBe('alpha beta gamma delta')
  })

  it('shows the new thread its own draft, keeps the old one, and never saves A under B', async () => {
    const storage = createMemoryStorage()
    await saveDraft(storage, 'thread-b', 'b was here')
    const client = setup({})
    const ui = (id: string) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer threadId={id} placeholder="Message Talos" />
        </ClientProvider>
      </StorageProvider>
    )
    const { rerender } = render(ui('thread-a'))
    await pause(20)
    await userEvent.type(screen.getByLabelText('Message'), 'for a only')
    rerender(ui('thread-b')) // same component, new thread, well inside the 300 ms debounce
    await pause(20)
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('b was here')
    await pause(400) // past the debounce
    expect(await loadDraft(storage, 'thread-b')).toBe('b was here')
    expect(await loadDraft(storage, 'thread-a')).toBe('for a only')
  })

  it('shows an empty box when the new thread has no draft', async () => {
    const storage = createMemoryStorage()
    const client = setup({})
    const ui = (id: string) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer threadId={id} placeholder="Message Talos" />
        </ClientProvider>
      </StorageProvider>
    )
    const { rerender } = render(ui('thread-a'))
    await pause(20)
    await userEvent.type(screen.getByLabelText('Message'), 'for a only')
    rerender(ui('thread-b'))
    await pause(400)
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('')
    expect(await loadDraft(storage, 'thread-b')).toBe('')
  })

  it("A to B to A before B is read: a prefill for A waits for A's draft, then lands after it", async () => {
    const storage = createMemoryStorage()
    await saveDraft(storage, 'thread-a', 'a draft')
    const client = setup({})
    const ui = (id: string) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer threadId={id} placeholder="Message Talos" />
        </ClientProvider>
      </StorageProvider>
    )
    const { rerender } = render(ui('thread-a'))
    await pause(30)
    rerender(ui('thread-b'))
    prefillComposer('thread-a', 'asked', 'append')
    rerender(ui('thread-a')) // back, with B's read still pending
    await pause(50)
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('a draft\n\nasked')
  })
})

it('keeps a refused send in its originating thread across a card route change', async () => {
  const storage = createMemoryStorage()
  const client = setup({})
  const pending = Promise.withResolvers<never>()
  client.sendMessage = () => pending.promise
  const ui = (threadId: string) => (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <Composer threadId={threadId} />
      </ClientProvider>
    </StorageProvider>
  )
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const v = render(ui('thread-a'))
  await userEvent.type(box(), 'only for A')
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  v.rerender(ui('thread-b'))
  await userEvent.type(box(), 'only for B')
  await act(async () => pending.reject(new Error('queue write refused')))
  expect(box().value).toBe('only for B')
})
