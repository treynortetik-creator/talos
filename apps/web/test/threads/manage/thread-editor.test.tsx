import { act, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { ThreadEditor } from '../../../src/features/threads/manage/ThreadEditor.tsx'
import { renderWith, setup } from '../../cards/helpers.tsx'

function Host({ created }: { created: (id: string) => void }) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Add
      </button>
      <ThreadEditor open={open} onOpenChange={setOpen} onCreated={created} />
    </>
  )
}

it.each(['applied', 'refused'])('keeps the next draft when the earlier write is %s', async (outcome) => {
  const client = setup()
  const gate = Promise.withResolvers<void>()
  const apply = client.patchConfig.bind(client)
  const patch = vi.spyOn(client, 'patchConfig').mockImplementationOnce(async (...args) => {
    await gate.promise
    if (outcome === 'refused') throw new Error('Write failed')
    return apply(...args)
  })
  const created = vi.fn()
  renderWith(<Host created={created} />, client)
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'First project' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create thread' }))
  expect(patch).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByText('Add'))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Second project' } })
  await act(async () => {
    gate.resolve()
    await patch.mock.results[0]?.value?.catch(() => {})
  })
  expect(client.store.getState().threads.some((thread) => thread.name === 'First project')).toBe(outcome === 'applied')
  expect(created).not.toHaveBeenCalled()
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Second project')
  expect(screen.queryByRole('alert')).toBeNull()
})
