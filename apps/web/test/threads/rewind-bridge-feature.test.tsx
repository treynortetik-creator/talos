// "Rewind chat" needs both ends (#1427): the relay passes the action, and the Mac's bridge runs it. A bridge from before rewind
// refuses the whole frame, so the menu must not offer it there, whatever the relay lists. The bridge says it in its own `workers.status`
// (`rewind`), and only a status sent since its last hello counts: an older bridge may have taken a newer one's place.
import {
  type MessageT,
  type PresenceT,
  REWIND_FEATURE,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const AT = '2026-12-21T12:00:00.000Z'
const LATER = '2026-12-21T12:05:00.000Z'
/** `hello`: when the relay heard this bridge's hello. */
const presence = (hello = AT, online = true): PresenceT => ({
  bridge_online: online,
  last_seen: AT,
  queue_depth: 0,
  features: [THREAD_SESSIONS_FEATURE],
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
const thread = {
  id: 'trip',
  name: 'Trip',
  kind: 'user',
  session: 'dedicated',
  runtime: 'sdk',
  archived: false,
} as unknown as ThreadT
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
const connect = (client: FakeClient, p: PresenceT) => act(() => client.store.setState({ presence: p }))

async function mount(o: { mac?: WorkersStatusT; relay?: string[] } = {}) {
  const client = setup({})
  client.loadHistory = vi.fn(async () => ({ hasMore: false }))
  client.sendOwnerFrame = vi.fn(async () => {})
  client.store.setState((s) => ({
    ...s,
    threads: [...s.threads, thread],
    messages: { ...s.messages, trip: [msg(1, 'owner'), msg(2, 'agent')] },
    lastSeq: 2,
    readySeq: 2,
    connection: 'online',
    relayFeatures: o.relay ?? [THREAD_SESSIONS_FEATURE, REWIND_FEATURE],
    presence: presence(),
  }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <Timeline threadId="trip" scrollRef={{ current: null }} onOpenItem={vi.fn()} />
      </MemoryRouter>
    </ClientProvider>,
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

describe('Rewind chat in the message menu', () => {
  it('is offered when the relay lists it and the connected Mac says it can', async () => {
    await mount({ mac: newMac })
    await openMenu()
    expect(item()).toBeTruthy()
  })

  it('is not offered with a relay that lists it and a Mac from before rewind', async () => {
    await mount({ mac: oldMac })
    await openMenu()
    expect(item()).toBeNull()
  })

  it('is not offered before the Mac has said anything', async () => {
    await mount()
    await openMenu()
    expect(item()).toBeNull()
  })

  it('is not offered when only the Mac can (an older relay refuses the action)', async () => {
    await mount({ mac: newMac, relay: [THREAD_SESSIONS_FEATURE] })
    await openMenu()
    expect(item()).toBeNull()
  })

  it('goes while the Mac is offline', async () => {
    const client = await mount({ mac: newMac })
    connect(client, presence(AT, false))
    await openMenu()
    expect(item()).toBeNull()
  })

  it('goes at once when another bridge takes over, and comes back only when that one says it can', async () => {
    const client = await mount({ mac: newMac })
    await openMenu()
    expect(item()).toBeTruthy()
    connect(client, presence(LATER)) // its hello, before its first status
    expect(item()).toBeNull()
    say(client, oldMac)
    expect(item()).toBeNull()
    say(client, newMac)
    expect(item()).toBeTruthy()
  })

  it('reads it from `ready` too (the app opened after the Mac spoke)', async () => {
    const client = await mount()
    act(() => client.emit('ready', { workers_status: newMac } as never))
    await openMenu()
    expect(item()).toBeTruthy()
  })
})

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
    expect((await screen.findByRole('alert')).textContent).toBe('Update Talos on your Mac to rewind this chat.')
    expect(client.sendOwnerFrame).not.toHaveBeenCalled()
  })

  it('sends nothing while the Mac is away or has only just come back', async () => {
    const client = await ask()
    connect(client, presence(AT, false))
    fireEvent.click(item() as HTMLElement)
    expect((await screen.findByRole('alert')).textContent).toContain('Wait a moment, then try again')
    connect(client, presence(LATER))
    fireEvent.click(item() as HTMLElement)
    expect((await screen.findByRole('alert')).textContent).toContain('Wait a moment, then try again')
    expect(client.sendOwnerFrame).not.toHaveBeenCalled()
  })
})
