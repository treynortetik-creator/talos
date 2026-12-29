// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { loadDraft, saveDraft } from '../../src/features/composer/composerStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

type Answer = { kind: 'ok'; text: string }
const held: { finish: (o: Answer) => void; asked: string[] } = { finish: () => {}, asked: [] }

vi.mock('../../src/features/session/store.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/session/store.ts')>()
  return {
    ...real,
    useSessionController: () => ({
      ...real.useSessionController(),
      // The Mac takes its time: the answer arrives when the test says so.
      runPalette: (_thread: string, pick: { name: string }) => {
        held.asked.push(pick.name)
        return new Promise<Answer>((res) => {
          held.finish = res
        })
      },
    }),
  }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('a command picked from the / list that answers late', () => {
  it('keeps the message the owner typed while it ran', async () => {
    const storage = createMemoryStorage()
    const { box } = await pickCompact(storage)
    // Compacting is under way. The owner writes the next message meanwhile.
    fireEvent.change(box, { target: { value: 'newer words' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    expect(await loadDraft(storage, 'general')).toBe('newer words')

    await act(async () => held.finish({ kind: 'ok', text: 'Compacted.' }))

    expect(box.value).toBe('newer words')
    expect(await loadDraft(storage, 'general')).toBe('newer words')
  })

  async function pickCompact(storage: ReturnType<typeof createMemoryStorage>) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    held.asked.length = 0
    const view = render(
      <StorageProvider storage={storage}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    await act(async () => {})
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '/compa' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    }) // "/compa" is the saved draft
    expect(await loadDraft(storage, 'general')).toBe('/compa')
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    expect(held.asked).toEqual(['compact'])
    return { box, ...view }
  }

  it('leaves a draft written from elsewhere alone when the owner left the thread while it ran', async () => {
    const storage = createMemoryStorage()
    const { unmount } = await pickCompact(storage)
    unmount()
    await saveDraft(storage, 'general', 'written on the way back') // e.g. the thread reopened and typed in
    await act(async () => held.finish({ kind: 'ok', text: 'Compacted.' }))

    expect(await loadDraft(storage, 'general')).toBe('written on the way back')
  })
})
