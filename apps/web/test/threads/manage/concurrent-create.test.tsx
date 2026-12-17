import { fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ThreadEditor } from '../../../src/features/threads/manage/ThreadEditor.tsx'
import { renderWith, setup } from '../../cards/helpers.tsx'

it('keeps the name for retry if a competing sync confirms a different creation', async () => {
  const client = setup()
  const apply = client.patchConfig.bind(client)
  vi.spyOn(client, 'patchConfig').mockImplementationOnce(async (patch) => {
    const threads = (patch.threads as Record<string, unknown>[]).map((t) =>
      t.name === 'Lunar notes' ? { ...t, name: 'Solar notes' } : t,
    )
    await apply({ threads })
  })
  const close = vi.fn()
  renderWith(<ThreadEditor open onOpenChange={close} />, client)
  const name = screen.getByLabelText('Name') as HTMLInputElement
  fireEvent.change(name, { target: { value: 'Lunar notes' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/try again/i)
  expect(close).not.toHaveBeenCalled()
  expect(name.value).toBe('Lunar notes')
  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(false))
  expect(client.store.getState().threads.map((t) => t.name)).toEqual(
    expect.arrayContaining(['Lunar notes', 'Solar notes']),
  )
})

it('does not accept a competing creation with the same name and different notifications, and a second Create is refused as a taken name', async () => {
  const client = setup()
  const apply = client.patchConfig.bind(client)
  vi.spyOn(client, 'patchConfig').mockImplementationOnce(async (patch) => {
    const threads = (patch.threads as Record<string, unknown>[]).map((t) =>
      t.name === 'Lunar notes' ? { ...t, notify: 'off' } : t,
    )
    await apply({ threads })
  })
  const close = vi.fn()
  renderWith(<ThreadEditor open onOpenChange={close} />, client)
  const name = screen.getByLabelText('Name') as HTMLInputElement
  fireEvent.change(name, { target: { value: 'Lunar notes' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  // the other creation now holds the name: the form says so (no duplicate row is made) and stays open with the typed name
  await vi.waitFor(() =>
    expect(screen.getByTestId('thread-name-issue').textContent).toMatch(/already called "Lunar notes"/),
  )
  expect(close).not.toHaveBeenCalled()
  expect(name.value).toBe('Lunar notes')

  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  expect(close).not.toHaveBeenCalled()
  const created = client.store.getState().threads.filter((t) => t.name === 'Lunar notes')
  expect(created.map((t) => t.notify)).toEqual(['off'])
})
