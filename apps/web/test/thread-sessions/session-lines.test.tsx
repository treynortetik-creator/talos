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
import { type SessionWordsInput, sessionWords } from '../../src/features/thread-sessions/words.ts'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

// The session status line (the mock the owner approved, 2026-11-13): the thread row shows it instead of the last message
// only when there is something to say; the phone header shows a pill that opens the whole sentence, with "Open the request"
// when a permission card waits.
describe('session status ui', () => {
  afterEach(cleanup)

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
  const status = (item: Partial<WorkerStatusItemT>, over: Partial<WorkersStatusT> = {}): WorkersStatusT => ({
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'trip', state: 'live', ...item }],
    governor: { state: 'ok' },
    at: new Date().toISOString(),
    ...over,
  })

  function mount(client: FakeClient, node: React.ReactNode) {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>{node}</MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  const row = () => screen.getByTestId('thread-row-trip')

  describe('the thread row', () => {
    it('waiting on the owner: the session line takes the preview’s place', async () => {
      const client = setup()
      dedicated(client)
      mount(client, <ThreadList />)
      await act(async () =>
        client.emit('workers.status', {
          status: status({ needs_you: { kind: 'trust this folder', since: since(12) } }),
        }),
      )
      const line = within(row()).getByTestId('session-line')
      expect(line.textContent).toMatch(/Needs you.*trust a folder/)
      expect(line.getAttribute('data-tone')).toBe('needs')
    })

    it('the Mac not reporting: says so, never a live line', async () => {
      const client = setup()
      dedicated(client)
      mount(client, <ThreadList />)
      await act(async () =>
        client.emit('workers.status', {
          status: status({ state: 'busy', turn_started_at: since(25) }, { supervisor_online: false, at: since(20) }),
        }),
      )
      expect(within(row()).getByTestId('session-line').textContent).toMatch(/^Mac offline · last heard /)
    })
  })

  describe('the phone header', () => {
    const thread = (client: FakeClient) => client.store.getState().threads.find((t) => t.id === 'trip') as ThreadT

    it('a pill with the word; a tap opens the sentence, the step at the Mac, and nothing to approve', async () => {
      const client = setup()
      dedicated(client)
      mount(client, <PhoneHeader thread={thread(client)} state={undefined} />)
      await act(async () =>
        client.emit('workers.status', {
          status: status({
            needs_you: {
              kind: 'usage limit',
              since: since(30),
              resets_at: new Date(Date.now() + 3 * 3_600_000).toISOString(),
              step: 'press Esc in its pane at the Mac',
            },
          }),
        }),
      )
      const pill = screen.getByTestId('phone-session-pill')
      expect(pill.textContent).toBe('Needs you')
      fireEvent.click(pill)
      const sheet = await screen.findByTestId('session-sheet')
      expect(sheet.textContent).toMatch(/Usage limit · resets /)
      expect(sheet.textContent).toContain('To go on: press Esc in its pane at the Mac')
      expect(within(sheet).queryByTestId('session-open-request')).toBeNull()
    })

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

    it('a pending permission card: "Needs you · a permission request" and the sheet opens it', async () => {
      const card = permissionCard()
      const client = setup({ cards: [card] })
      dedicated(client)
      mount(client, <PhoneHeader thread={thread(client)} state={undefined} />)
      await act(async () =>
        client.emit('workers.status', { status: status({ state: 'busy', turn_started_at: since(4) }) }),
      )
      fireEvent.click(screen.getByTestId('phone-session-pill'))
      const sheet = await screen.findByTestId('session-sheet')
      expect(sheet.textContent).toContain('Needs you · a permission request')
      expect(within(sheet).getByTestId('session-open-request').getAttribute('href')).toBe(`/card/${card.id}`)
    })

    it('this page not connected: the last picture, never said as live', async () => {
      const client = setup()
      dedicated(client)
      mount(client, <PhoneHeader thread={thread(client)} state={undefined} />)
      await act(async () =>
        client.emit('workers.status', { status: status({ state: 'busy', turn_started_at: since(4) }) }),
      )
      await act(async () => client.store.setState({ connection: 'offline' }))
      expect(screen.getByTestId('phone-session-pill').getAttribute('aria-label')).toMatch(/^Offline: Not connected/)
    })
  })
})

// The words a thread session's status is shown in (sessionWords), state by state: the table the mock and the UI read.
describe('session words', () => {
  const NOW = Date.parse('2026-11-13T01:00:00.000Z') // 10:00 AM in Tokyo
  const ZONE = 'Asia/Tokyo' // no DST, so the times below read the same all year
  const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()
  const item = (o: Partial<WorkerStatusItemT>): WorkerStatusItemT => ({ thread_id: 'trip', state: 'live', ...o })
  const words = (o: Partial<WorkerStatusItemT> | undefined, more: Partial<SessionWordsInput> = {}) =>
    sessionWords({ item: o ? item(o) : undefined, now: NOW, supervisorOnline: true, timeZone: ZONE, ...more })

  describe('sessionWords', () => {
    it.each<[string, Partial<WorkerStatusItemT>, Partial<SessionWordsInput>, string]>([
      ['waits for an approval', { turn_started_at: ago(5) }, { pendingCard: true }, 'needs'],
      ['is at the usage limit', { needs_you: { kind: 'usage limit', since: ago(40) } }, {}, 'needs'],
      ['works', { state: 'busy', turn_started_at: ago(25) }, {}, 'working'],
      ['has worked for 3 hours', { state: 'busy', turn_started_at: ago(190) }, {}, 'long'],
      ['is ready', { state: 'live' }, {}, 'idle'],
      ['was stopped by the owner', { state: 'parked', parked_at: ago(30), stopped_why: 'owner' }, {}, 'parked'],
      ['crashed', { state: 'parked', stopped_why: 'crash', restarts_1h: 3 }, {}, 'failed'],
      ['failed', { state: 'failed', error: 'needs_mac', error_at: ago(3) }, {}, 'failed'],
    ])('a session that %s is not shown as anything else', (_name, o, more, tone) => {
      expect(words(o, more).tone).toBe(tone)
    })

    it('a label it does not know is never shown, short or long', () => {
      const w = words({ needs_you: { kind: 'Allow /home/alex/run.sh', since: ago(12) } })
      expect(w.short).toBe('Needs you at the Mac')
      expect(w.long).toMatch(/9:48 AM.*needs you/)
    })

    it('Mac offline: the last known picture, said as such, never live', () => {
      const w = words({ state: 'busy', turn_started_at: ago(25) }, { supervisorOnline: false, statusAt: ago(20) })
      expect(w.tone).toBe('offline')
      expect(w.short).toBe('Mac offline · last heard 9:40 AM')
      expect(w.long).toContain('Last known: Working on your message since 9:35 AM.')
      expect(w.long).toContain("The Mac isn't reporting (last heard 9:40 AM)")
    })

    it('Mac offline keeps the way to a pending request', () => {
      expect(words({ state: 'busy' }, { supervisorOnline: false, pendingCard: true }).openCard).toBe(true)
    })
  })
})

// A thread whose own session stopped at the usage limit says so in one full line above the message box, with Details.
describe('usage limit line', () => {
  afterEach(cleanup)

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

  function open(autoContinue = true): FakeClient {
    const client = setup()
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({
      ...cur,
      threads: [...cur.threads, trip],
      dedicated: { enabled: true },
      auto_continue_at_limit: autoContinue,
    })
    const presence = client.store.getState().presence
    client.store.setState({
      config: next,
      threads: next.threads,
      presence: { ...presence, features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    })
    renderWith(<ThreadScreen />, client, '/t/trip', '/t/:thread')
    return client
  }
  const emit = (client: FakeClient, item: Partial<WorkerStatusItemT>) => {
    const status: WorkersStatusT = {
      supported: true,
      supervisor_online: true,
      threads: [{ thread_id: 'trip', state: 'live', ...item }],
      governor: { state: 'ok' },
      at: new Date().toISOString(),
    }
    return act(async () => client.emit('workers.status', { status }))
  }
  const atLimit = (): Partial<WorkerStatusItemT> => ({
    needs_you: {
      kind: 'usage limit',
      since: new Date(Date.now() - 60_000).toISOString(),
      resets_at: new Date(Date.now() + 3_600_000).toISOString(),
      step: 'press Esc in its pane at the Mac',
    },
  })

  describe('the usage-limit line in the thread', () => {
    it('stands above the message box, uncut, and Details opens the whole story', async () => {
      const client = open()
      await emit(client, atLimit())
      const line = screen.getByTestId('usage-limit-line')
      const text = within(line).getByText(/^Usage limit reached\. It resets (at|on) .+ [AP]M\.$/)
      expect(text.className).not.toMatch(/truncate|line-clamp|sr-only/)
      expect(
        screen.getByTestId('composer').compareDocumentPosition(line) & Node.DOCUMENT_POSITION_PRECEDING,
      ).toBeTruthy()
      fireEvent.click(within(line).getByRole('button', { name: 'Details' }))
      const sheet = await screen.findByTestId('session-sheet')
      expect(sheet.textContent).toContain('To go on: press Esc in its pane at the Mac')
    })

    it('goes when the limit does, and never shows for another wait', async () => {
      const client = open()
      await emit(client, atLimit())
      expect(screen.queryByTestId('usage-limit-line')).not.toBeNull()
      await emit(client, { needs_you: { kind: 'sign in', since: new Date().toISOString() } })
      expect(screen.queryByTestId('usage-limit-line')).toBeNull()
    })
  })
})

// The thread's persistent line for parked messages (no automatic hand-over to Main, 12-15): "N messages waiting · Have Main take it".
// It shows while the bridge reports `waiting` for the thread AND the relay lists MAIN_TAKE_FEATURE (an older relay refuses the action),
// goes with the field, and its button sends `main_take` with the hash of the list the owner saw. jsdom only.
describe('waiting line', () => {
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
