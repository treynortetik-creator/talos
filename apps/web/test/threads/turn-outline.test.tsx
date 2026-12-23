import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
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
