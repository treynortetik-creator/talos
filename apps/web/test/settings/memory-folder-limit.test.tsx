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

it("a merge with another tab's save never ticks past the limit (#1793)", async () => {
  const client = setup()
  const folders = Array.from({ length: MEMORY_ROOTS_MAX + 5 }, (_, i) => ({
    name: `f${String(i).padStart(2, '0')}`,
    notes: 1,
  }))
  const names = folders.map((f) => f.name)
  const ten = names.slice(0, 10)
  const twenty = names.slice(0, MEMORY_ROOTS_MAX)
  const list = vi.spyOn(client.memoryFolders!, 'list')
  const set = vi
    .spyOn(client.memoryFolders!, 'set')
    .mockResolvedValue({ chosen: twenty, folders, enabled: true } as never)
  list.mockResolvedValueOnce({ chosen: ten, folders, enabled: true } as never)
  list.mockResolvedValue({ chosen: twenty, folders, enabled: true } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  fireEvent.click(await screen.findByRole('checkbox', { name: /^f24/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText(/changed on another device/)
  expect(screen.getAllByRole('checkbox').filter((b) => (b as HTMLInputElement).checked).length).toBeLessThanOrEqual(
    MEMORY_ROOTS_MAX,
  )
  // the owner's 21st tick was left off with the limit line, so the choice equals the Mac's and there is nothing to send
  expect(screen.getByTestId('memory-folders').textContent).toMatch(/20 folders/)
  for (const call of set.mock.calls) expect(call[0].length).toBeLessThanOrEqual(MEMORY_ROOTS_MAX)
})
