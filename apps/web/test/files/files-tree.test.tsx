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

it('the preview path is a breadcrumb that opens a sibling, returns focus on Escape, and says when the folder is gone', async () => {
  const client = setup()
  const files = client.files!
  const base = { threadId: 'general', root: '/project', more: 0 }
  const listings: Record<string, unknown> = {
    '': { ...base, path: '', entries: [{ kind: 'dir', name: 'docs' }] },
    docs: {
      ...base,
      path: 'docs',
      entries: [
        { kind: 'file', name: 'a.txt' },
        { kind: 'file', name: 'b.txt' },
      ],
    },
  }
  vi.spyOn(files, 'list').mockImplementation(async (_t, p) => {
    const l = listings[p]
    if (!l) throw new Error('Folder is gone')
    return l as never
  })
  vi.spyOn(files, 'read').mockImplementation(
    async (_t, p) => ({ kind: 'text', size: 1, text: `body of ${p}`, truncated: false, nextOffset: null }) as never,
  )
  renderWith(<Folder />, client)
  fireEvent.click(await screen.findByRole('treeitem', { name: 'docs' }))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'a.txt' }))
  const nav = await screen.findByRole('navigation', { name: 'File path' })
  const trigger = await screen.findByRole('button', { name: 'a.txt' })
  expect(nav.contains(trigger)).toBe(true)
  trigger.focus()
  fireEvent.click(trigger)
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  fireEvent.click(await screen.findByRole('menuitem', { name: 'b.txt' }))
  expect(await screen.findByText('body of docs/b.txt')).toBeTruthy()
  // the parent folder disappears
  delete listings.docs
  fireEvent.click(await screen.findByRole('button', { name: 'b.txt' }))
  expect((await screen.findAllByText('Folder is gone')).length).toBeGreaterThan(0)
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
