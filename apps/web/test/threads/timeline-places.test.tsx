import type { MessageT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('loads unread history before marking it read', async () => {
  Element.prototype.scrollIntoView = vi.fn()
  const msg = (seq: number, thread = 'general'): MessageT => ({
    id: `m_${thread}_${String(seq).padStart(4, '0')}`,
    thread_id: thread,
    author: 'agent',
    kind: 'text',
    text: `message ${seq}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq,
    created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
  })
  const range = (from: number, to: number, thread = 'general') =>
    Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, thread))

  const client = setup()
  client.store.setState({ messages: { general: range(11, 60) }, unread: { general: 60 }, readUpto: { general: 0 } })
  client.loadHistory = async () => {
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: range(1, 60) } }))
    return { hasMore: false }
  }
  renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
  expect(client.store.getState().unread.general).toBe(60) // nothing marked before the page lands
  const marker = await screen.findByTestId('unread-marker')
  expect(marker.nextElementSibling?.textContent).toContain('message 1')
})
