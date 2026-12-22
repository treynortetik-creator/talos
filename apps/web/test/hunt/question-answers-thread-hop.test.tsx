// Answer a card of several questions, hop to another thread before Send, come back. Through the real thread route.
import { type CardT, composeDialogCard, type WorkerDialogT } from '@talos-app/protocol'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { expect, it } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

const NOW = Date.now()
it('the picks and the typed words of an unanswered question card survive a hop to another thread', async () => {
  const dialog: WorkerDialogT = {
    id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
    kind: 'agent_question',
    subject: null,
    options: [],
    cursor: null,
    questions: [
      { header: 'Color', question: 'Which color?', options: ['Red', 'Blue'] },
      { header: 'Size', question: 'Which size?', options: ['Small', 'Other…'], free_text: 1 },
    ],
    seen_at: new Date(NOW).toISOString(),
    expires_at: new Date(NOW + 900_000).toISOString(),
  }
  const card = composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
    dialog,
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT
  const client = setup({ cards: [card] })
  const other = client.store.getState().threads.find((t) => t.id !== 'general')?.id
  expect(other).toBeTruthy()
  const router = createMemoryRouter([{ path: '/t/:thread', element: <ThreadScreen /> }], {
    initialEntries: ['/t/general'],
  })
  render(
    <ClientProvider client={client}>
      <RouterProvider router={router} />
    </ClientProvider>,
  )
  const group = (h: string) => screen.findByRole('group', { name: new RegExp(`^${h}`) })
  const blue = async () => within(await group('Color')).getByRole('radio', { name: 'Blue' }) as HTMLInputElement
  fireEvent.click(await blue())
  fireEvent.click(within(await group('Size')).getByRole('radio', { name: 'Other…' }))
  fireEvent.change(within(await group('Size')).getByRole('textbox'), { target: { value: 'the one from last week' } })
  expect((await blue()).checked).toBe(true)
  await act(() => router.navigate(`/t/${other}`))
  expect(screen.queryByRole('group', { name: /^Color/ })).toBeNull()
  await act(() => router.navigate('/t/general'))
  expect((await blue()).checked).toBe(true)
  expect((within(await group('Size')).getByRole('textbox') as HTMLInputElement).value).toBe('the one from last week')
})
