import { MEMORY_FOLDER_NOTES_MAX } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MemoryFoldersSection } from '../../src/features/settings/MemoryFoldersSection.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('labels a count that hit the Mac cap as "1000+ notes", not exactly 1000', async () => {
  const client = setup()
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({
    chosen: [],
    folders: [
      { name: 'journal', notes: MEMORY_FOLDER_NOTES_MAX },
      { name: 'small', notes: 999 },
    ],
  } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  const row = (await screen.findByRole('checkbox', { name: /^journal/ })).parentElement as HTMLElement
  expect(row.textContent).toMatch(/1,?000\+ notes/)
  const small = screen.getByRole('checkbox', { name: /^small/ }).parentElement as HTMLElement
  expect(small.textContent).toContain('999 notes')
})
