import {
  AgentConfig,
  type AgentConfigT,
  type CardT,
  composePermissionCard,
  MAIN_TAKE_FEATURE,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkerStatusItemT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PhoneHeader } from '../../src/features/phone/PhoneHeader.tsx'
import { WaitingLine } from '../../src/features/thread-sessions/WaitingLine.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

const trip: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
}

const status = (item: Partial<WorkerStatusItemT> = {}, over: Partial<WorkersStatusT> = {}): WorkersStatusT => ({
  supported: true,
  supervisor_online: true,
  threads: [{ thread_id: 'trip', state: 'live', ...item }],
  governor: { state: 'ok' },
  at: new Date().toISOString(),
  ...over,
})

// The session status line (the mock the owner approved, 2026-11-13): the thread row shows it instead of the last message
// only when there is something to say; the phone header shows a pill that opens the whole sentence, with "Open the request"
// when a permission card waits.
describe('session status ui', () => {
  afterEach(cleanup)

  function dedicated(client: FakeClient) {
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], dedicated: { enabled: true } })
    const presence = client.store.getState().presence
    client.store.setState({
      config: next,
      threads: next.threads,
      presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    })
  }

  const since = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
  function mount(client: FakeClient, node: React.ReactNode) {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>{node}</MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('the phone header', () => {
    const thread = (client: FakeClient) => client.store.getState().threads.find((t) => t.id === 'trip') as ThreadT

    const permissionCard = (): CardT =>
      composePermissionCard({
        request: {
          request_id: 'abcde',
          tool_name: 'Bash',
          description: 'Run the tests',
          input_preview: '{"command": "pnpm test"}',
        },
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
        thread_id: 'trip',
        now: Date.now(),
        client_version: '2.1.312',
      })

    it('the phone header opens the pending permission request', async () => {
      const card = permissionCard()
      const client = setup({ cards: [card] })
      dedicated(client)
      mount(client, <PhoneHeader thread={thread(client)} state={undefined} />)
      await act(async () =>
        client.emit('workers.status', { status: status({ state: 'busy', turn_started_at: since(4) }) }),
      )
      fireEvent.click(screen.getByTestId('phone-session-pill'))
      const sheet = await screen.findByTestId('session-sheet')

      expect(within(sheet).getByTestId('session-open-request').getAttribute('href')).toBe(`/card/${card.id}`)
    })
  })
})

// The thread's persistent line for parked messages (no automatic hand-over to Main, 12-15): "N messages waiting · Have Main take it".
// It shows while the bridge reports `waiting` for the thread AND the relay lists MAIN_TAKE_FEATURE (an older relay refuses the action),
// goes with the field, and its button sends `main_take` with the hash of the list the owner saw. jsdom only.
describe('waiting line', () => {
  afterEach(cleanup)

  const waiting = { count: 2, ids_hash: 'abc123def456abcd', oldest_at: '2026-12-15T10:00:00.000Z' }
  function mount(client: FakeClient) {
    client.store.setState({ relayFeatures: [MAIN_TAKE_FEATURE] })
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
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain('The list of waiting messages changed'),
      )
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
  })
})
