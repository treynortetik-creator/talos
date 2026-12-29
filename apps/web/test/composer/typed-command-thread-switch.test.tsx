// #726 R1-1: a typed session command that fails after the owner switched threads must not write into the other thread's box.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

const held: { finish: (o: { kind: 'error'; text: string; local: true }) => void } = { finish: () => {} }

vi.mock('../../src/features/session/store.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/session/store.ts')>()
  return {
    ...real,
    useSessionController: () => ({
      ...real.useSessionController(),
      typed: (_t: string, body: string) =>
        body === '/compact'
          ? () =>
              new Promise((res) => {
                held.finish = res
              })
          : null,
    }),
  }
})

afterEach(() => {
  cleanup()
  useComposerStore.setState(useComposerStore.getInitialState())
})

describe('a typed command that fails', () => {
  async function startCommand() {
    const client = createFakeClient()
    const storage = createMemoryStorage()
    const ui = (id: string) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>
          <Composer key={id} threadId={id} />
        </ClientProvider>
      </StorageProvider>
    )
    const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    const { rerender } = render(ui('thread-a'))
    await userEvent.type(box(), '/compact')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    return { box, rerender, ui }
  }

  it('keeps the refused command in its own thread', async () => {
    const { box, rerender, ui } = await startCommand()
    rerender(ui('thread-b'))
    await userEvent.type(box(), 'hi')
    await act(async () => held.finish({ kind: 'error', text: 'Not now.', local: true }))
    expect(box().value).toBe('hi')
    expect(useComposerStore.getState().sendFailure['thread-a']?.texts).toEqual(['/compact'])
  })

  it('puts nothing back when a sign-out wiped the composer while the command ran', async () => {
    const { rerender } = await startCommand()
    rerender(<div />) // the sign-out unmounts the box ...
    resetComposer() // ... and wipes what the composer held
    await act(async () => held.finish({ kind: 'error', text: 'Not now.', local: true }))
    expect(useComposerStore.getState().sendFailure['thread-a']).toBeUndefined()
  })
  it('keeps both the command and what was typed while it ran', async () => {
    const { box: getBox } = await startCommand()
    const box = getBox()
    expect(box.value).toBe('')
    await userEvent.type(box, 'newer words')
    held.finish({ kind: 'error', text: 'Not now.', local: true })
    await waitFor(() => expect(box.value).toBe('/compact\n\nnewer words'))
  })
})
