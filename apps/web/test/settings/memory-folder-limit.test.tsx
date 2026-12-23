import { MEMORY_ROOTS_MAX } from '@talos-app/protocol'
import { fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MemoryFoldersSection } from '../../src/features/settings/MemoryFoldersSection.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('stops at the folder limit and says so, so Save never sends a 21st name', async () => {
  const client = setup()
  const folders = Array.from({ length: MEMORY_ROOTS_MAX + 1 }, (_, i) => ({ name: `folder-${i + 1}`, notes: 1 }))
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({ chosen: [], folders, enabled: false } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  await screen.findAllByRole('checkbox')
  for (const box of screen.getAllByRole('checkbox') as HTMLInputElement[]) {
    if (!box.disabled) fireEvent.click(box)
  }
  expect(screen.getAllByRole('checkbox').filter((b) => (b as HTMLInputElement).checked)).toHaveLength(MEMORY_ROOTS_MAX)
  expect(screen.getByTestId('memory-folders').textContent).toMatch(/20 folders/)
})
