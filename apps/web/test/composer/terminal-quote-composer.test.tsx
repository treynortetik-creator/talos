// "Quote in chat": a quote waits in the draft as a removable item, the owner sees it and can take it out, and nothing goes
// out until Send. It is in memory only and goes with the rest of the composer on a session end.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { makeQuote } from '../../src/features/composer/terminalQuote.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useComposerStore.setState(useComposerStore.getInitialState())
})

const quote = (text = 'error: boom') => makeQuote('Build agent', text) as NonNullable<ReturnType<typeof makeQuote>>

function setup(threadId = 'general') {
  const client = createFakeClient()
  const send = vi.spyOn(client, 'sendMessage')
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <Composer threadId={threadId} />
      </ClientProvider>
    </StorageProvider>,
  )
  return { client, send }
}

describe('pending terminal quotes', () => {
  it('shows a quote with its label, sends nothing when it is added, and can be removed', async () => {
    const { send } = setup()
    useComposerStore.getState().addQuote('general', quote())
    expect(await screen.findByText('Build agent · 1 line')).toBeTruthy()
    expect(screen.getByText('error: boom')).toBeTruthy()
    expect(send).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /Remove quote Build agent/ }))
    expect(screen.queryByText('Build agent · 1 line')).toBeNull()
    expect(useComposerStore.getState().quotes.general ?? []).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('goes out inside the message on Send, in a fence, and is cleared', async () => {
    const { send } = setup()
    useComposerStore.getState().addQuote('general', quote())
    await userEvent.type(await screen.findByRole('textbox'), 'what broke?')
    await userEvent.click(screen.getByRole('button', { name: /send/i }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      threadId: 'general',
      text: 'what broke?\n\nTerminal output, Build agent · 1 line:\n```\nerror: boom\n```',
    })
    expect(useComposerStore.getState().quotes.general ?? []).toHaveLength(0)
  })

  it('can be sent alone, with no typed words', async () => {
    const { send } = setup()
    useComposerStore.getState().addQuote('general', quote())
    await userEvent.click(await screen.findByRole('button', { name: /send/i }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  })

  it('refuses plainly when the message would be too long, sends nothing and keeps the quote', async () => {
    const { send } = setup()
    for (const n of [1, 2]) useComposerStore.getState().addQuote('general', quote(`${n}`.repeat(16_000)))
    await userEvent.type(await screen.findByRole('textbox'), 'see this')
    await userEvent.click(screen.getByRole('button', { name: /send/i }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/too long/i)
    expect(send).not.toHaveBeenCalled()
    expect(useComposerStore.getState().quotes.general).toHaveLength(2)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('see this')
  })

  it('comes back when the send fails', async () => {
    const { send } = setup()
    send.mockRejectedValueOnce(new Error('down'))
    useComposerStore.getState().addQuote('general', quote())
    await userEvent.click(await screen.findByRole('button', { name: /send/i }))
    await waitFor(() => expect(useComposerStore.getState().quotes.general).toHaveLength(1))
    expect(await screen.findByText('Build agent · 1 line')).toBeTruthy()
  })

  it('is kept per thread, never added twice, and emptied by resetComposer', () => {
    const s = useComposerStore.getState()
    s.addQuote('a', quote())
    s.addQuote('a', quote())
    s.addQuote('b', quote('other'))
    expect(useComposerStore.getState().quotes.a).toHaveLength(1)
    expect(useComposerStore.getState().quotes.b).toHaveLength(1)
    resetComposer()
    expect(useComposerStore.getState().quotes).toEqual({})
  })

  it('writes nothing to storage, neither when added nor on Send, and leaves another thread untouched', async () => {
    const storage = createMemoryStorage()
    const put = vi.spyOn(storage, 'put')
    const client = createFakeClient()
    render(
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    useComposerStore.getState().addQuote('general', quote('secret-looking output'))
    await userEvent.click(await screen.findByRole('button', { name: /send/i }))
    await waitFor(() => expect(useComposerStore.getState().quotes.general ?? []).toHaveLength(0))
    for (const call of put.mock.calls) expect(JSON.stringify(call)).not.toContain('secret-looking output')
    expect(useComposerStore.getState().quotes.other).toBeUndefined()
  })
})
