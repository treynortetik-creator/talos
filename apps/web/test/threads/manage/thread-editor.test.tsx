import { act, fireEvent, screen, waitFor } from '@testing-library/react'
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

it('creates a side chat under the current thread with its own conversation', async () => {
  const client = setup()
  const parent = client.store.getState().threads.find((t) => t.id === 'general')!
  const created = vi.fn()
  renderWith(<ThreadEditor open parent={parent} onOpenChange={() => {}} onCreated={created} />, client)
  fireEvent.click(screen.getByRole('button', { name: 'Start side chat' }))
  await waitFor(() => expect(created).toHaveBeenCalledWith('side_chat'))
  expect(client.store.getState().threads.find((t) => t.id === 'side_chat')).toMatchObject({
    parent_id: parent.id,
    session: 'dedicated',
  })
})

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

it('saves only the first name when Enter is pressed again during creation', async () => {
  const client = setup()
  const gate = Promise.withResolvers<void>()
  const apply = client.patchConfig.bind(client)
  const patch = vi.spyOn(client, 'patchConfig').mockImplementation(async (...args) => {
    await gate.promise
    return apply(...args)
  })
  const created = vi.fn()
  renderWith(<Host created={created} />, client)
  const field = screen.getByLabelText('Name')
  fireEvent.change(field, { target: { value: 'First name' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  fireEvent.change(field, { target: { value: 'Newer name 🌙 שלום' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  await act(async () => {
    gate.resolve()
    await patch.mock.results[0]?.value
  })
  expect(patch).toHaveBeenCalledTimes(1)
  expect(created).toHaveBeenCalledTimes(1)
  expect(client.store.getState().threads.some((thread) => thread.name === 'First name')).toBe(true)
})

it('keeps the limit message without sending a request when Enter is pressed at 40 threads', () => {
  const client = setup()
  client.store.setState(({ threads }) => ({
    threads: Array.from({ length: 40 }, (_, i) => ({ ...threads[0]!, id: `thread_${i}` })),
  }))
  const patch = vi.spyOn(client, 'patchConfig')
  renderWith(<Host created={vi.fn()} />, client)
  const field = screen.getByLabelText('Name')
  fireEvent.change(field, { target: { value: 'One more' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(patch).not.toHaveBeenCalled()
  expect(screen.getByTestId('thread-limit-note').textContent).toContain('You have 40 threads, including archived ones.')
})
