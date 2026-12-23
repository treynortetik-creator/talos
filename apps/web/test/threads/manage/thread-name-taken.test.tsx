import { fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ThreadEditor } from '../../../src/features/threads/manage/ThreadEditor.tsx'
import { ThreadOverviewPage } from '../../../src/features/threads/overview/ThreadOverview.tsx'
import { renderWith, setup } from '../../cards/helpers.tsx'

const TAKEN = (n: string) => `Another thread is already called "${n}". Pick a different name.`

async function withTwo() {
  const client = setup()
  const created = vi.fn()
  const view = renderWith(<ThreadEditor open onOpenChange={() => {}} onCreated={created} />, client)
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Errands' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  await waitFor(() => expect(created).toHaveBeenCalled())
  view.unmount()
  return client
}

it('Thread settings: a name another thread has shows the sentence inline and does not save', async () => {
  const client = await withTwo()
  const thread = client.store.getState().threads.find((t) => t.id === 'errands')!
  const patch = vi.spyOn(client, 'patchConfig')
  renderWith(<ThreadOverviewPage thread={thread} tab="settings" />, client)
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' general ' } })
  expect(screen.getByTestId('thread-name-issue').textContent).toBe(TAKEN('general'))
  expect(screen.getByLabelText('Name').getAttribute('aria-invalid')).toBe('true')
  const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
  expect(save.disabled).toBe(true)
  fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Enter' }) // Enter must not save it either
  expect(patch).not.toHaveBeenCalled()
  expect(client.store.getState().threads.find((t) => t.id === 'errands')?.name).toBe('Errands')
})

it('New thread: a taken name shows the sentence and Create does nothing; an empty field says it needs a name', async () => {
  const client = setup()
  const created = vi.fn()
  const patch = vi.spyOn(client, 'patchConfig')
  renderWith(<ThreadEditor open onOpenChange={() => {}} onCreated={created} />, client)
  expect(screen.queryByTestId('thread-name-issue')).toBeNull() // a fresh, untouched field is not scolded
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'GENERAL' } })
  expect(screen.getByTestId('thread-name-issue').textContent).toBe(TAKEN('GENERAL'))
  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Enter' })
  expect(patch).not.toHaveBeenCalled()
  expect(created).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  ' } })
  expect(screen.getByTestId('thread-name-issue').textContent).toBe('A thread needs a name.')
})
