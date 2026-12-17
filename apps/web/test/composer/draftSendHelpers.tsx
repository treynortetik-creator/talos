// Shared by the draft-send-race tests: a memory store whose reads can be made slow, and the box mounted on it.

import { act, fireEvent, render, screen } from '@testing-library/react'
import { vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage, type Storage, type StoreName } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

/** `base` is the same data read at once: it stands for another tab, whose own reads and writes are not slow. */
export function slowReadStorage(): { storage: Storage; base: Storage; slow: (ms: number) => void } {
  const base = createMemoryStorage()
  let delay = 0
  const storage: Storage = {
    ...base,
    get: <T,>(store: StoreName, key: string) =>
      delay === 0
        ? base.get<T>(store, key)
        : new Promise<T | undefined>((resolve) => setTimeout(() => resolve(base.get<T>(store, key)), delay)),
  }
  return {
    storage,
    base,
    slow: (ms) => {
      delay = ms
    },
  }
}

export const mountBox = (storage: Storage) =>
  render(
    <StorageProvider storage={storage}>
      <ClientProvider client={setup({})}>
        <Composer threadId="general" placeholder="Message" />
      </ClientProvider>
    </StorageProvider>,
  )

/** Moves the fake clock in small steps, so the answers that fall due inside the span settle in order. */
export async function advance(ms: number, step = 10): Promise<void> {
  for (let left = ms; left > 0; left -= step) await act(async () => void vi.advanceTimersByTime(Math.min(step, left)))
}

export const typeInBox = (value: string) => fireEvent.change(screen.getByLabelText('Message'), { target: { value } })
export const pressSend = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }))

export const hideTab = () => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
}
export const unhideTab = () => Reflect.deleteProperty(document, 'visibilityState')

/** A box with 'first message' typed and saved, ready for Send; reads become slow afterwards. */
export async function boxWithSavedDraft(ms: number) {
  const s = slowReadStorage()
  mountBox(s.storage)
  await act(async () => {})
  typeInBox('first message')
  await advance(400)
  s.slow(ms)
  return s
}
