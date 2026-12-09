import { fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

function Folder() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

it('opens an unvisited filtered folder with Right and can retry a failed listing', async () => {
  const client = setup()
  const files = client.files!
  const base = { threadId: 'general', root: '/project', more: 0 }
  const list = vi
    .spyOn(files, 'list')
    .mockResolvedValueOnce({ ...base, path: '', entries: [{ kind: 'dir', name: 'reports' }] })
    .mockRejectedValueOnce(new Error('Listing failed'))
    .mockResolvedValueOnce({ ...base, path: 'reports', entries: [{ kind: 'file', name: 'reports.txt' }] })
  renderWith(<Folder />, client)
  const folder = await screen.findByRole('treeitem', { name: 'reports' })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'reports' } })
  expect(folder.getAttribute('aria-expanded')).toBe('false')
  fireEvent.keyDown(folder, { key: 'ArrowRight' })
  await screen.findByText('Listing failed')
  fireEvent.keyDown(folder, { key: 'ArrowRight' })
  expect(await screen.findByRole('treeitem', { name: 'reports.txt' })).toBeTruthy()
  expect(folder.getAttribute('aria-expanded')).toBe('true')
  expect(list).toHaveBeenCalledTimes(3)
})
