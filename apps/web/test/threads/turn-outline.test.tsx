import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

function message(seq: number, author: MessageT['author'], text: string, kind: MessageT['kind'] = 'text'): MessageT {
  return {
    id: `msg_${seq}`,
    seq,
    author,
    text,
    kind,
    thread_id: 'general',
    format: 'plain',
    via: 'app',
    created_at: '2026-10-01T12:00:00Z',
    attachments: [],
  }
}

it('previews the final answer for each owner prompt and jumps to the selected message', async () => {
  const client = setup()
  const rows = [
    message(1, 'owner', 'Same prompt'),
    message(2, 'agent', 'Checking'),
    message(3, 'agent', 'Ready'),
    message(4, 'owner', 'Card title', 'card'),
    message(5, 'owner', 'Same prompt'),
  ]
  client.store.setState((s) => ({ ...s, messages: { general: rows } }))
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
  const rail = screen.queryByRole('button', { name: /Jump to message/ })
  expect(rail).toBeTruthy()
  if (!rail) return
  fireEvent.focus(rail)
  fireEvent.keyDown(rail, { key: 'Home' })
  expect(rail.textContent).toContain('Ready')
  expect(rail.textContent).not.toContain('Checking')
  fireEvent.keyDown(rail, { key: 'ArrowDown' })
  act(() =>
    client.store.setState((s) => ({ ...s, messages: { general: [message(0, 'owner', 'Earlier prompt'), ...rows] } })),
  )
  fireEvent.keyDown(rail, { key: 'Enter' })
  expect(scroll.mock.instances.at(-1)).toBe(screen.getAllByTestId('msg-owner').at(-1))
})

it('opens an accessible turn picker and selects by ID when prompt text repeats', async () => {
  const client = setup()
  const rows = [
    message(1, 'owner', 'Review'),
    message(2, 'agent', 'First answer'),
    message(3, 'owner', 'Attached card', 'card'),
    message(4, 'owner', 'Review'),
    message(5, 'agent', 'Second answer'),
  ]
  client.store.setState((s) => ({ ...s, messages: { general: rows } }))
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
  const browse = screen.getByRole('button', { name: 'Browse turns' })
  expect(browse.closest('header')).not.toBeNull()
  fireEvent.click(browse)
  const picker = within(await screen.findByRole('dialog', { name: 'Conversation turns' }))
  expect(picker.queryByText('Attached card')).toBeNull()
  fireEvent.click(picker.getByRole('button', { name: 'Review First answer' }))
  expect(scroll.mock.instances.at(-1)).toBe(screen.getAllByTestId('msg-owner')[0])
  expect(screen.queryByRole('dialog', { name: 'Conversation turns' })).toBeNull()
})

it('keeps the selected prompt in place when an in-flight history page lands', async () => {
  const client = setup()
  const rows = [message(2, 'owner', 'First loaded prompt'), message(3, 'owner', 'Selected prompt')]
  client.store.setState((s) => ({ ...s, messages: { general: rows } }))
  const page = Promise.withResolvers<{ hasMore: boolean }>()
  client.loadHistory = vi.fn(() => page.promise)
  renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
  expect(client.loadHistory).toHaveBeenCalled()
  const timeline = screen.getByTestId('timeline')
  let height = 2000
  Object.defineProperties(timeline, { scrollHeight: { get: () => height }, clientHeight: { value: 500 } })
  Element.prototype.scrollIntoView = vi.fn(() => {
    timeline.scrollTop = 800
  })
  const rail = screen.getByRole('button', { name: /Jump to message/ })
  fireEvent.focus(rail)
  fireEvent.keyDown(rail, { key: 'End' })
  fireEvent.keyDown(rail, { key: 'Enter' })
  fireEvent.scroll(timeline)
  await act(async () => {
    height += 300
    client.store.setState((s) => ({ ...s, messages: { general: [message(1, 'owner', 'Earlier prompt'), ...rows] } }))
    page.resolve({ hasMore: false })
  })
  expect(timeline.scrollTop).toBe(1100)
})

it('keeps the chosen turn in view when the first unread marker arrives', () => {
  const client = setup()
  const rows = [message(1, 'owner', 'Earlier'), message(2, 'owner', 'Later'), message(3, 'agent', 'Reply')]
  client.store.setState((s) => {
    const { readySeq: _ready, ...rest } = s
    return { ...rest, connection: 'connecting', messages: { general: rows } }
  })
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
  fireEvent.click(screen.getByRole('button', { name: 'Browse turns' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Earlier' }))
  const prompt = screen.getAllByTestId('msg-owner')[0]
  expect(scroll.mock.contexts.at(-1)).toBe(prompt)
  act(() =>
    client.store.setState({ connection: 'online', readySeq: 1, unread: { general: 1 }, readUpto: { general: 2 } }),
  )
  expect(screen.getByTestId('unread-marker')).toBeTruthy()
  expect(scroll.mock.contexts.at(-1)).toBe(prompt)
})
