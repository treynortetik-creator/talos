// The real App: from a card of one thread to a card of another, the box shows the second thread's own draft (here none),
// and the first thread's words stay stored under the first thread.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('card route to a card of another thread', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('VITE_FAKE', '1')
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    Element.prototype.scrollIntoView = () => {}
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
  })

  it('keeps each thread its own draft', async () => {
    const { App } = await import('../../src/App.tsx')
    const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
    const { createMemoryStorage } = await import('../../src/lib/storage.ts')
    const { loadDraft } = await import('../../src/features/composer/composerStore.ts')
    const client = createFakeClient()
    const first = client.store.getState().cards[0]
    if (!first) throw new Error('the fake client seeds a card')
    const second = { ...first, id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4ZZ', thread_id: 'inbox' }
    client.store.setState((s) => ({ ...s, cards: [...s.cards, second] }))
    const storage = createMemoryStorage()
    window.history.pushState({}, '', `/card/${first.id}`)
    render(<App client={client} storage={storage} />)
    const box = async () => (await screen.findByLabelText('Message')) as HTMLTextAreaElement
    await pause(30)
    await userEvent.type(await box(), 'for the first thread')
    act(() => {
      window.history.pushState({}, '', `/card/${second.id}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await waitFor(async () => expect((await box()).value).toBe(''))
    await pause(450)
    expect((await box()).value).toBe('')
    expect(await loadDraft(storage, first.thread_id)).toBe('for the first thread')
    expect(await loadDraft(storage, 'inbox')).toBe('')
  })
})
