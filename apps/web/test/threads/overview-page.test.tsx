import {
  AgentConfig,
  type AgentConfigT,
  type MessageT,
  type PresenceT,
  REWIND_FEATURE,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  WAITING_EDIT_FEATURE,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { onPresence } from '../../src/lib/socket-frames-threads.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { LocationProbe, makeCard, renderWith, setup } from '../cards/helpers.tsx'

const tripThread: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'agent',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
}

// The thread Overview page (header + tabs): what it shows from the store, where it is reached from, and that the fields that
// moved into its tabs save through the same config.patch path as before.
describe('overview', () => {
  afterEach(cleanup)

  const trip: ThreadT = { ...tripThread, session_opts: { model: 'opus', idle_park_min: 30 } }
  const garden: ThreadT = { ...trip, id: 'garden', name: 'Garden', order: 3 }

  function seed(extra: Record<string, unknown> = {}): FakeClient {
    const c = setup()
    const cur = c.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip, garden], ...extra })
    c.store.setState((s) => ({
      ...s,
      config: next,
      threads: next.threads,
      presence: { ...s.presence, bridge_online: true },
    }))
    return c
  }
  const cfg = (c: FakeClient) => c.store.getState().config as AgentConfigT
  const patches = (c: FakeClient) =>
    c.sent.filter((f) => f.type === 'config.patch') as unknown as Array<{ patch: Record<string, unknown> }>

  function page(c: FakeClient, id = 'trip', tab?: string) {
    const t = c.store.getState().threads.find((x) => x.id === id) as ThreadT
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={c}>
          <MemoryRouter>
            <ThreadOverviewPage thread={t} {...(tab ? { tab } : {})} />
            <LocationProbe />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }
  describe('Overview tab', () => {
    it("renders this thread's pending card with its real buttons, and not another thread's", () => {
      const c = seed()
      c.store.setState((s) => ({
        ...s,
        cards: [
          makeCard({ thread_id: 'trip', title: 'Book the train', primary_label: 'Book it' }),
          makeCard({ thread_id: 'garden', title: 'Order seeds', primary_label: 'Order' }),
        ],
      }))
      page(c)
      const doing = within(screen.getByTestId('overview-doing'))
      expect(doing.getByText('Book the train')).toBeTruthy()
      expect(doing.getByRole('button', { name: /Book it/ })).toBeTruthy()
      expect(screen.queryByText('Order seeds')).toBeNull()
    })
  })

  it.each([true, undefined])('archiving frees a place only on a Mac that says so (%s)', (says) => {
    const c = seed()
    page(c, 'trip', 'settings')
    act(() => c.emit('workers.status', { status: { threads: [], active_threads: says } } as never))
    expect(screen.getByTestId('archive-only-note').textContent?.includes('and frees its place')).toBe(says === true)
  })
  describe('Save sends only what the owner changed', () => {
    it('a name changed elsewhere meanwhile is not overwritten by a color change', async () => {
      const c = seed()
      page(c, 'trip', 'settings')
      // renamed on the phone after this page opened
      const cur = cfg(c)
      const renamed = cur.threads.map((t) => (t.id === 'trip' ? { ...t, name: 'Holiday' } : t))
      c.store.setState((s) => ({ ...s, config: { ...cur, threads: renamed }, threads: renamed }))
      await userEvent.click(screen.getByRole('button', { name: 'Violet color' }))
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(patches(c).length).toBe(1))
      const sent = ((patches(c).at(0)?.patch.threads ?? []) as Array<Record<string, unknown>>).find(
        (t) => t.id === 'trip',
      )
      expect(sent?.color).toBeTruthy()
      expect(sent).not.toHaveProperty('name')
      expect(cfg(c).threads.find((t) => t.id === 'trip')?.name).toBe('Holiday')
    })
  })
})

// "Rewind chat" needs both ends (#1427): an older bridge refuses the frame, so the menu must not offer it there, whatever the relay
// lists. The bridge says it in `workers.status` (`rewind`), and only a status sent since its last hello counts.
describe('rewind bridge feature', () => {
  afterEach(cleanup)

  const AT = '2026-12-21T12:00:00.000Z'
  const LATER = '2026-12-21T12:05:00.000Z'
  /** `hello`: when the relay heard this bridge's hello. */
  const presence = (hello = AT, online = true): PresenceT => ({
    bridge_online: online,
    last_seen: AT,
    queue_depth: 0,
    features: [THREAD_SESSIONS_FEATURE, WAITING_EDIT_FEATURE],
    features_at: hello,
  })
  /** `workers.status` as a bridge from before rewind sends it, and as this one does. */
  const oldMac: WorkersStatusT = {
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'trip', state: 'live', runtime: 'sdk' }],
    governor: { state: 'ok' },
    at: AT,
  }
  const newMac = { ...oldMac, rewind: true } as WorkersStatusT
  const thread: ThreadT = { ...tripThread, session: 'dedicated', runtime: 'sdk' }
  const msg = (i: number, author: 'owner' | 'agent'): MessageT => ({
    id: `m_${i}`,
    thread_id: 'trip',
    author,
    kind: 'text',
    text: `message ${i}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq: i,
    created_at: AT,
  })

  const say = (client: FakeClient, status: WorkersStatusT) => act(() => client.emit('workers.status', { status }))
  const connect = (client: FakeClient, p: PresenceT) =>
    act(() => onPresence({ set: client.store.setState, appliedSync: { seen: false } } as never, p as never))

  async function mount(o: { mac?: WorkersStatusT } = {}) {
    const client = setup({})
    client.loadHistory = vi.fn(async () => ({ hasMore: false }))
    client.sendOwnerFrame = vi.fn(async () => {})
    client.store.setState((s) => ({
      threads: [...s.threads, thread],
      messages: { ...s.messages, trip: [msg(1, 'owner'), msg(2, 'agent')] },
      lastSeq: 2,
      readySeq: 2,
      connection: 'online',
      relayFeatures: [THREAD_SESSIONS_FEATURE, REWIND_FEATURE],
      presence: presence(),
    }))
    renderWith(
      <>
        <Timeline threadId="trip" scrollRef={{ current: null }} onOpenItem={vi.fn()} />
        <Composer threadId="trip" />
      </>,
      client,
    )
    await act(async () => {}) // the fake client's own first `ready` (it carries no status) comes before what the test says
    if (o.mac) say(client, o.mac)
    return client
  }
  const openMenu = async () => {
    fireEvent.click(screen.getAllByTestId('msg-actions')[0] as HTMLElement)
    await screen.findByTestId('msg-copy')
  }
  const item = () => screen.queryByRole('button', { name: 'Rewind chat' })

  describe('the "Rewind chat?" question left open', () => {
    const ask = async () => {
      const client = await mount({ mac: newMac })
      await openMenu()
      fireEvent.click(item() as HTMLElement)
      await screen.findByText('Rewind chat?')
      return client
    }

    it('sends the rewind to the same Mac', async () => {
      const client = await ask()
      fireEvent.click(item() as HTMLElement)
      await waitFor(() => expect(client.sendOwnerFrame).toHaveBeenCalledTimes(1))
      expect(
        vi.mocked(client.sendOwnerFrame as NonNullable<FakeClient['sendOwnerFrame']>).mock.calls[0]?.[0],
      ).toMatchObject({
        type: 'thread.session.control',
        thread_id: 'trip',
        action: 'rewind',
        message_id: 'm_1',
      })
    })

    it('sends nothing once an older Mac has connected, and says what to do', async () => {
      const client = await ask()
      connect(client, presence(LATER))
      say(client, oldMac)
      fireEvent.click(item() as HTMLElement)
      expect((await screen.findByRole('alert')).textContent).toMatch(/Update Talos/)
      expect(client.sendOwnerFrame).not.toHaveBeenCalled()
    })
  })
})
