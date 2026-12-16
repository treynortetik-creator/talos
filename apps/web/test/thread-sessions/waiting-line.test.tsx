// The thread's persistent line for parked messages (no automatic hand-over to Main, 12-15): "N messages waiting · Have Main take it".
// It shows while the bridge reports `waiting` for the thread AND the relay lists MAIN_TAKE_FEATURE (an older relay refuses the action),
// goes with the field, and its button sends `main_take` with the hash of the list the owner saw. jsdom only.
import { MAIN_TAKE_FEATURE, type WorkerStatusItemT, type WorkersStatusT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WaitingLine } from '../../src/features/thread-sessions/WaitingLine.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const waiting = { count: 2, ids_hash: 'abc123def456abcd', oldest_at: '2026-12-15T10:00:00.000Z' }
const status = (item: Partial<WorkerStatusItemT> = {}): WorkersStatusT => ({
  supported: true,
  supervisor_online: true,
  threads: [{ thread_id: 'trip', state: 'live', ...item }],
  governor: { state: 'ok' },
  at: new Date().toISOString(),
})

function mount(client: FakeClient, o: { feature?: boolean } = {}) {
  const feature = o.feature ?? true
  client.store.setState({ relayFeatures: feature ? [MAIN_TAKE_FEATURE] : [] })
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <WaitingLine threadId="trip" />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}
const emit = (client: FakeClient, item?: Partial<WorkerStatusItemT>) =>
  act(async () => client.emit('workers.status', { status: status(item) }))

describe('the waiting line', () => {
  it('shows the count and the button while messages are parked', async () => {
    const client = setup()
    mount(client)
    await emit(client, { waiting })
    expect(screen.getByTestId('waiting-line').textContent).toContain('2 messages waiting')
    expect(screen.getByRole('button', { name: 'Have Main take it' })).toBeTruthy()
    await emit(client, { waiting: { ...waiting, count: 1 } })
    expect(screen.getByTestId('waiting-line').textContent).toContain('1 message waiting')
  })

  it('is hidden when nothing is parked, and goes when the count does', async () => {
    const client = setup()
    mount(client)
    await emit(client)
    expect(screen.queryByTestId('waiting-line')).toBeNull()
    await emit(client, { waiting })
    expect(screen.getByTestId('waiting-line')).toBeTruthy()
    await emit(client)
    expect(screen.queryByTestId('waiting-line')).toBeNull()
  })

  it('is hidden when the relay does not list the feature (an older relay would refuse the action)', async () => {
    const client = setup()
    mount(client, { feature: false })
    await emit(client, { waiting })
    expect(screen.queryByTestId('waiting-line')).toBeNull()
  })

  it('is about this thread only', async () => {
    const client = setup()
    mount(client)
    await act(async () =>
      client.emit('workers.status', {
        status: {
          ...status(),
          threads: [{ thread_id: 'garden', state: 'live', waiting }],
        },
      }),
    )
    expect(screen.queryByTestId('waiting-line')).toBeNull()
  })

  it('the button sends main_take with the hash it showed, and says why when the Mac refuses', async () => {
    const client = setup()
    const sent: Array<Record<string, unknown>> = []
    client.sendOwnerFrame = vi.fn(async (frame: Record<string, unknown>) => {
      sent.push(frame)
      queueMicrotask(() =>
        client.emit('session.control.result', {
          control_id: frame.control_id as string,
          ok: false,
          text: 'The list of waiting messages changed. Look at it again, then try again.',
          at: new Date().toISOString(),
        }),
      )
    }) as typeof client.sendOwnerFrame
    mount(client)
    await emit(client, { waiting })
    fireEvent.click(screen.getByRole('button', { name: 'Have Main take it' }))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      type: 'thread.session.control',
      thread_id: 'trip',
      action: 'main_take',
      ids_hash: waiting.ids_hash,
    })
    expect(sent[0]).not.toHaveProperty('wake_id')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The list of waiting messages changed'))
  })

  it('after the Mac accepted the take the button stays off until a newer status arrives (never a second tap on the old list)', async () => {
    const client = setup()
    const sent: Array<Record<string, unknown>> = []
    client.sendOwnerFrame = vi.fn(async (frame: Record<string, unknown>) => {
      sent.push(frame)
      queueMicrotask(() =>
        client.emit('session.control.result', {
          control_id: frame.control_id as string,
          ok: true,
          text: 'Main is taking 2 messages.',
          at: new Date().toISOString(),
        }),
      )
    }) as typeof client.sendOwnerFrame
    mount(client)
    await emit(client, { waiting })
    const button = () => screen.getByRole('button', { name: 'Have Main take it' }) as HTMLButtonElement
    fireEvent.click(button())
    await waitFor(() => expect(sent).toHaveLength(1))
    await waitFor(() => expect(button().textContent).toBe('Have Main take it')) // no longer "Asking Main…"
    expect(button().disabled).toBe(true)
    fireEvent.click(button())
    expect(sent).toHaveLength(1)
    await emit(client, { waiting: { ...waiting, count: 1, ids_hash: 'fedcba9876543210' } }) // the Mac's next picture
    expect(button().disabled).toBe(false)
  })

  it('wraps on a phone: the words may break and the row may wrap, nothing forces it wider than the screen', async () => {
    const client = setup()
    mount(client)
    await emit(client, { waiting })
    const line = screen.getByTestId('waiting-line')
    expect(line.className).toContain('flex-wrap')
    expect(line.firstElementChild?.className).toContain('min-w-0')
  })
})
