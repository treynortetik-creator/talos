// #2337: a row's menu marks read what was there when the menu opened, never a message that arrived while it was open.
// Both menus (Home's "Mark done", the thread row's "Mark read"), and what the real client then leaves on the badge.
import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { ThreadRowMenu } from '../../src/features/threads/ThreadRowMenu.tsx'
import type { TalosClient } from '../../src/lib/client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const at = '2026-10-28T15:00:00.000Z'
const msg = (seq: number, text: string): MessageT => ({
  id: `m_01JBF3V7Q8K2M4N6P8R0S2T${seq}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text,
  format: 'markdown',
  attachments: [],
  via: 'app',
  created_at: at,
  seq,
})
const old = msg(500, 'Old news')
const fresh = msg(501, 'Server is down')

function seeded(unread: number) {
  const client = setup()
  client.store.setState((s) => ({
    cards: [],
    statuses: {},
    unread: { general: unread },
    messages: { ...s.messages, general: [old] },
    lastSeq: 500,
  }))
  return client
}
const arrives = (client: TalosClient, unread: number) =>
  act(() =>
    client.store.setState((s) => ({
      unread: { general: unread },
      messages: { ...s.messages, general: [old, fresh] },
      lastSeq: 501,
    })),
  )
function Row({ client }: { client: TalosClient }) {
  const thread = client.store.getState().threads.find((t) => t.id === 'general')
  if (!thread) throw new Error('no general thread')
  return (
    <ThreadRowMenu thread={thread} swipe>
      <span>row</span>
    </ThreadRowMenu>
  )
}
const openRowMenu = () => fireEvent.contextMenu(screen.getByTestId('menu-wrap-general'))
const openHomeMenu = () => fireEvent.click(screen.getByRole('button', { name: /More actions for General/ }))

describe('the mark each menu sends', () => {
  it('Home: Mark done covers what was there when the menu opened', () => {
    const client = seeded(1)
    const read = vi.spyOn(client, 'markThreadRead')
    renderWith(<HomeScreen />, client)
    openHomeMenu()
    arrives(client, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    expect(read.mock.calls).toEqual([['general', 500, { unreadThen: 1 }]])
  })

  it('thread row: Mark read covers what was there when the menu opened, and a menu opened again covers the rest', async () => {
    const client = seeded(1)
    client.markThreadRead = vi.fn(() => true)
    renderWith(<Row client={client} />, client)
    openRowMenu()
    arrives(client, 2)
    fireEvent.click(screen.getByTestId('row-read'))
    expect(client.markThreadRead).toHaveBeenLastCalledWith('general', 500, { needConnection: true, unreadThen: 1 })
    await waitFor(() => expect(screen.queryByTestId('row-menu')).toBeNull())
    openRowMenu()
    fireEvent.click(screen.getByTestId('row-read'))
    expect(client.markThreadRead).toHaveBeenLastCalledWith('general', 501, { needConnection: true, unreadThen: 2 })
  })
})
