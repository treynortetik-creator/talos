import { act, fireEvent, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { renderWith } from '../cards/helpers.tsx'
import { card, world } from './world.tsx'

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: 'side', ghosts: [], opened: new Set() })
})

it('the bell shows an Inbox card and keeps Mark all read when the card leaves', () => {
  const client = world([card({ thread_id: 'inbox' })])
  const trip = { thread_id: 'trip', state: 'needs_you' as const, since: new Date().toISOString() }
  client.store.setState({ statuses: { trip }, unread: { bills: 2 } })
  renderWith(<BellList />, client)
  const lines = document.querySelectorAll('[data-bell-line]')
  expect(document.querySelector('[aria-label="New"]')).toBeNull()
  expect(lines).toHaveLength(1)
  expect(lines[0]?.textContent).toContain('Inbox')
  expect(screen.getByText('Mark all read')).toBeTruthy()

  act(() => client.store.setState({ cards: [] }))
  expect(screen.getByText('Nothing needs your attention.')).toBeTruthy()
  const action = screen.getByText('Mark all read')
  vi.spyOn(client, 'markThreadRead').mockReturnValueOnce(false)
  fireEvent.click(action)
  expect(screen.getByText('Not connected, so nothing was marked read.')).toBeTruthy()
  expect(client.store.getState().unread.bills).toBe(2)
  fireEvent.click(action)
  expect(client.store.getState().unread.bills).toBe(0)
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByText('Mark all read')).toBeNull()
})
