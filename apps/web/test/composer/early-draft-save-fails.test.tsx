// #726 R1-2: words typed before the stored draft was read, then the box is left: if saving them fails, they are not lost silently.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

it('puts the typed words back with a note when the save after leaving fails, and raises no unhandled rejection', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (e: unknown) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  const inner = createMemoryStorage()
  const gate = Promise.withResolvers<void>()
  const storage: Storage = {
    ...inner,
    get: async (s, k) => {
      await gate.promise
      return inner.get(s, k)
    },
    put: async () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    },
  }
  useComposerStore.setState({ sendFailure: {} })
  const { unmount } = render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  fireEvent.change(box, { target: { value: 'typed before the read' } })
  unmount()
  await act(async () => gate.resolve())
  await act(async () => new Promise((r) => setTimeout(r, 50)))
  process.off('unhandledRejection', onUnhandled)
  expect(unhandled).toEqual([])
  expect(useComposerStore.getState().sendFailure.general?.texts).toEqual(['typed before the read'])
})

it('puts nothing back when a sign-out wipes the composer while the failing save is pending', async () => {
  const inner = createMemoryStorage()
  const readGate = Promise.withResolvers<void>()
  const writeGate = Promise.withResolvers<void>()
  const storage: Storage = {
    ...inner,
    get: async (s, k) => {
      await readGate.promise
      return inner.get(s, k)
    },
    put: async () => {
      await writeGate.promise
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    },
  }
  useComposerStore.setState({ sendFailure: {} })
  const { unmount } = render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )
  fireEvent.change(screen.getByLabelText('Message') as HTMLTextAreaElement, { target: { value: 'old owner words' } })
  unmount()
  await act(async () => readGate.resolve()) // the save starts: its write is pending
  resetComposer() // a sign-out wipes the composer meanwhile
  await act(async () => writeGate.resolve())
  await act(async () => new Promise((r) => setTimeout(r, 50)))
  expect(useComposerStore.getState().sendFailure.general).toBeUndefined()
})
