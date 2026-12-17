import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { ThreadEditor } from '../../../src/features/threads/manage/ThreadEditor.tsx'
import { ThreadOverviewPage } from '../../../src/features/threads/overview/ThreadOverview.tsx'
import { renderWith, setup } from '../../cards/helpers.tsx'

it('Create sends the name as the field holds it, even when the last keys have not reached the form state (#1625)', async () => {
  const client = setup()
  const created = vi.fn()
  renderWith(<ThreadEditor open onOpenChange={() => {}} onCreated={created} />, client)
  const field = screen.getByLabelText('Name') as HTMLInputElement
  fireEvent.change(field, { target: { value: 'egret' } })
  // the rest of the name is in the field, but its change has not been handled yet
  field.value = 'egretta'
  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  await waitFor(() => expect(created).toHaveBeenCalled())
  expect(client.store.getState().threads.find((t) => t.id === created.mock.calls[0]?.[0])?.name).toBe('egretta')
})

it('a rename typed in Thread settings says it is not saved until it is (#1625)', async () => {
  const client = setup()
  const thread = client.store.getState().threads.find((t) => t.id === 'general')!
  renderWith(<ThreadOverviewPage thread={thread} tab="settings" />, client)
  expect(screen.queryByTestId('unsaved')).toBeNull()
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'kestrel' } })
  expect(screen.getByTestId('unsaved')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByTestId('unsaved')).toBeNull())
})
