import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

function Folder() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

it('lists the folder again when the tab comes back, keeping the filter', async () => {
  const client = setup()
  const base = { threadId: 'general', root: '/project', more: 0, path: '' }
  const list = vi
    .spyOn(client.files!, 'list')
    .mockResolvedValueOnce({ ...base, entries: [{ kind: 'file', name: 'ملاحظات-🌙.txt' }] })
    .mockResolvedValue({
      ...base,
      entries: [
        { kind: 'file', name: 'ملاحظات-🌙.txt' },
        { kind: 'file', name: 'نسخة-🌙.txt' },
      ],
    })
  renderWith(<Folder />, client)
  await screen.findByRole('treeitem', { name: 'ملاحظات-🌙.txt' })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '🌙' } })
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  expect(await screen.findByRole('treeitem', { name: 'نسخة-🌙.txt' })).toBeTruthy()
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('🌙')
  expect(list).toHaveBeenCalledTimes(2)
})
