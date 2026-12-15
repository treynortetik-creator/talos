import { fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('explains an empty file and continues uploading the other files', async () => {
  const client = setup()
  const upload = client.uploadMedia.bind(client)
  const send = vi.spyOn(client, 'uploadMedia').mockImplementation((file, meta) => {
    if (!file.size) return Promise.reject(new Error('HTTP 400'))
    return upload(file, meta)
  })
  renderWith(<ThreadFilesScreen />, client, '/files?t=general')
  const files = [new File([], 'empty.txt'), new File(['a'], 'control.txt')]
  fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files } })
  await waitFor(() => expect(screen.getByTestId('files-upload-line').textContent).toMatch(/empty.txt.*is empty/i))
  expect(send.mock.calls.map(([file]) => file.size)).toEqual([1])
  expect(await screen.findByRole('treeitem', { name: 'control.txt' })).toBeTruthy()
})

it('explains the 200-character name limit before sending the bytes', async () => {
  const client = setup()
  const send = vi.spyOn(client, 'uploadMedia')
  renderWith(<ThreadFilesScreen />, client, '/files?t=general')
  const files = [new File(['sample'], `${'a'.repeat(197)}.txt`)]
  fireEvent.change(await screen.findByTestId('files-upload-input'), { target: { files } })
  await waitFor(() => expect(screen.getByTestId('files-upload-line').textContent).toMatch(/200|shorten|rename/i))
  expect(send).not.toHaveBeenCalled()
})
