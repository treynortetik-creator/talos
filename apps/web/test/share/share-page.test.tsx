import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShareScreen } from '../../src/features/share/index.tsx'
import { memoryPendingStore } from '../../src/features/share/shareTarget.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

describe('share upload stall', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  async function sharePage(client: TalosClient) {
    const store = memoryPendingStore()
    const blob = new Blob(['x'], { type: 'image/jpeg' })
    await store.put({ id: 'p1', at: Date.now(), files: [{ name: 'ticket.jpg', type: 'image/jpeg', blob }] } as never)
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/share?pending=p1']}>
          <Routes>
            <Route path="/share" element={<ShareScreen store={store} />} />
            <Route path="/t/:thread" element={<p data-testid="landed">thread</p>} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    const send = await screen.findByRole('button', { name: 'Send' })
    fireEvent.change(screen.getByLabelText(/What should .* do\?/), { target: { value: 'file this' } })
    return send
  }

  it('the share page gives a stalled upload up too, keeps the note, and can be tried again', async () => {
    const client = createFakeClient()
    const works = client.uploadMedia
    const started = Promise.withResolvers<AbortSignal>()
    const socket = createSocketClient({
      storage: createMemoryStorage(),
      fetchImpl: async (_, init) =>
        new Promise<Response>((_, reject) => {
          const signal = init?.signal
          if (!signal) throw new Error('expected a cancellable upload')
          started.resolve(signal)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
    })
    client.uploadMedia = socket.uploadMedia
    const send = await sharePage(client)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(send)
    const signal = await started.promise
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000)
    })
    expect(signal.aborted).toBe(true)
    const button = screen.getByRole('button', { name: /Send/ }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect((screen.getByLabelText(/What should .* do\?/) as HTMLTextAreaElement).value).toBe('file this')
    expect(client.sent).toHaveLength(0)
    socket.close()
    vi.useRealTimers()
    client.uploadMedia = works
    fireEvent.click(button)
    expect(await screen.findByTestId('landed')).toBeTruthy()
    expect(client.sent).toHaveLength(1)
    expect(client.sent[0]).toMatchObject({ type: 'message', text: 'file this' })
  })
})
