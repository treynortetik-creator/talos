import type { MessageT } from '@talos-app/protocol'
import { screen, waitFor } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

const msg = (seq: number): MessageT => ({
  id: `m_${String(seq).padStart(4, '0')}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
})
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i))

it('opens at the end with just the newest rows, even with a question waiting', async () => {
  onTestFinished(() => void vi.restoreAllMocks())
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.querySelectorAll('[data-msg-id]').length * 100
  })
  const open = (last: Partial<MessageT>) => {
    const client = setup({ ready: true })
    client.store.setState({ messages: { general: [...range(1, 199), { ...msg(200), ...last }] } })
    return renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
  }
  const place = () => [screen.getByTestId('timeline').scrollHeight, screen.getByTestId('timeline').scrollTop]
  const { unmount } = open({})
  expect(place()).toEqual([4000, 4000])
  await waitFor(() => expect(place()).toEqual([20_000, 20_000]))
  unmount()
  open({ choices: ['Yes', 'No'] })
  expect(place()).toEqual([4000, 4000])
  expect(screen.getByTestId('msg-choices')).toBeTruthy()
})

it('loads unread history before marking it read', async () => {
  Element.prototype.scrollIntoView = vi.fn()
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
