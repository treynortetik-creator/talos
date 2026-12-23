import { fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

function Folder() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

it('switches a workspace Markdown file between rendered and source, keeping the fetched characters across Show more', async () => {
  const client = setup()
  const files = client.files!
  const base = { threadId: 'general', root: '/project', more: 0 }
  vi.spyOn(files, 'list').mockResolvedValue({ ...base, path: '', entries: [{ kind: 'file', name: 'notes.md' }] })
  const first = '---\ntitle: Notes\n---\n\n# Heading\n\n```js\nlet a = 1\n'
  const second = '\nmore after the fence\n'
  vi.spyOn(files, 'read')
    .mockResolvedValueOnce({ kind: 'text', size: 99, text: first, truncated: true, nextOffset: first.length } as never)
    .mockResolvedValueOnce({ kind: 'text', size: 99, text: second, truncated: false, nextOffset: null } as never)
  renderWith(<Folder />, client)
  fireEvent.click(await screen.findByRole('treeitem', { name: 'notes.md' }))
  const viewer = await screen.findByTestId('files-viewer')
  await screen.findByRole('button', { name: 'Source' })
  expect(screen.getByRole('button', { name: 'Rendered' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Source' }))
  expect(viewer.textContent).toContain('title: Notes')
  expect(viewer.textContent).toContain('```js')
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  await vi.waitFor(() => expect(viewer.textContent).toContain('more after the fence'))
  expect(screen.getByRole('button', { name: 'Source' }).getAttribute('aria-pressed')).toBe('true')
  expect(viewer.textContent).toContain('```js')
  fireEvent.click(screen.getByRole('button', { name: 'Rendered' }))
  expect(viewer.textContent).not.toContain('```js')
})

it('says an opened folder is empty, and retries a failed folder in place without closing it', async () => {
  const client = setup()
  const files = client.files!
  const base = { threadId: 'general', root: '/project', more: 0 }
  const list = vi
    .spyOn(files, 'list')
    .mockResolvedValueOnce({
      ...base,
      path: '',
      entries: [
        { kind: 'dir', name: 'blank' },
        { kind: 'dir', name: 'broken' },
      ],
    })
    .mockResolvedValueOnce({ ...base, path: 'blank', entries: [] })
    .mockRejectedValueOnce(new Error('Listing failed'))
    .mockResolvedValueOnce({ ...base, path: 'broken', entries: [{ kind: 'file', name: 'a.txt' }] })
  renderWith(<Folder />, client)
  fireEvent.click(await screen.findByRole('treeitem', { name: 'blank' }))
  expect((await screen.findByRole('status')).textContent).toBe('This folder is empty.')
  const broken = screen.getByRole('treeitem', { name: 'broken' })
  fireEvent.click(broken)
  await screen.findByText('Listing failed')
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
  expect(await screen.findByRole('treeitem', { name: 'a.txt' })).toBeTruthy()
  expect(broken.getAttribute('aria-expanded')).toBe('true')
  expect(list).toHaveBeenCalledTimes(4)
  expect(list).toHaveBeenLastCalledWith('general', 'broken')
})
