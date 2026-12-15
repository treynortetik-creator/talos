// One long unbroken folder name must not widen the list: the fieldset can shrink, so every row keeps its note count (#862).
import { screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MemoryFoldersSection } from '../../src/features/settings/MemoryFoldersSection.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('lets the folder list shrink and truncates the long name', async () => {
  const client = setup()
  const long = `project-${'w'.repeat(70)}`
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({
    chosen: [],
    folders: [
      { name: 'journal', notes: 3 },
      { name: long, notes: 5 },
    ],
  } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  const box = await screen.findByRole('checkbox', { name: new RegExp(`^${long}`) })
  expect(box.closest('fieldset')?.className).toContain('min-w-0')
  expect(screen.getByText(long).className).toContain('truncate')
})
