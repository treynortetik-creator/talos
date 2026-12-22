import { MEMORY_ROOTS_WORDING } from '@talos-app/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MEMORY_FOLDERS_TEXT, MemoryFoldersSection } from '../../src/features/settings/MemoryFoldersSection.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

it('clears the offline alert when the Mac reconnects and returns its folders', async () => {
  const client = setup()
  vi.spyOn(client.memoryFolders!, 'list').mockRejectedValueOnce(new TalosClientError('mac_offline', 'Offline'))
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  expect((await screen.findByRole('alert')).textContent).toContain('offline')
  for (const online of [false, true]) {
    act(() => client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: online } })))
  }
  expect(await screen.findByText('notes')).toBeTruthy()
  expect(screen.queryByRole('alert')?.textContent ?? '').not.toContain('offline')
})

it('clears the saved confirmation when a box is checked after saving', async () => {
  const client = setup()
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({
    chosen: [],
    folders: [
      { name: 'notes', notes: 1 },
      { name: 'journal', notes: 2 },
    ],
  } as never)
  vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({
    chosen: ['notes'],
    folders: [
      { name: 'notes', notes: 1 },
      { name: 'journal', notes: 2 },
    ],
  } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  fireEvent.click(await screen.findByRole('checkbox', { name: /^notes/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(await screen.findByText(/^Saved\./)).toBeTruthy()
  fireEvent.click(screen.getByRole('checkbox', { name: /^journal/ }))
  expect(screen.queryByText(/^Saved\./)).toBeNull()
})

it('keeps still-listed checked folders when a save is refused because one was renamed', async () => {
  const client = setup()
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({
    chosen: [],
    folders: [
      { name: 'notes', notes: 1 },
      { name: 'journal', notes: 2 },
    ],
  } as never)
  vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({
    chosen: [],
    folders: [
      { name: 'archive', notes: 1 },
      { name: 'journal', notes: 2 },
    ],
    error: "One of those folders isn't in your agent folder any more. Pick again.",
  } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  fireEvent.click(await screen.findByRole('checkbox', { name: /^journal/ }))
  fireEvent.click(screen.getByRole('checkbox', { name: /^notes/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Pick again')
  expect((screen.getByRole('checkbox', { name: /^journal/ }) as HTMLInputElement).checked).toBe(true)
  expect((screen.getByRole('checkbox', { name: /^archive/ }) as HTMLInputElement).checked).toBe(false)
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
})

it('does not save over a folder another tab saved: it shows the newer choice and asks to review', async () => {
  const client = setup()
  const folders = [
    { name: 'notes', notes: 1 },
    { name: 'journal', notes: 2 },
  ]
  const list = vi.spyOn(client.memoryFolders!, 'list')
  list.mockResolvedValueOnce({ chosen: [], folders } as never)
  const set = vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({ chosen: ['journal'], folders } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  fireEvent.click(await screen.findByRole('checkbox', { name: /^journal/ }))
  // another tab saved notes meanwhile
  list.mockResolvedValue({ chosen: ['notes'], folders } as never)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect((await screen.findByRole('alert')).textContent).toContain('another')
  expect(set).not.toHaveBeenCalled()
  expect((screen.getByRole('checkbox', { name: /^notes/ }) as HTMLInputElement).checked).toBe(true)
  expect((screen.getByRole('checkbox', { name: /^journal/ }) as HTMLInputElement).checked).toBe(true)
})

it('does not say Notes is off when clearing the picker leaves a nested root enabled', async () => {
  const client = setup()
  const folders = [{ name: 'notes', notes: 1 }]
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({ chosen: ['notes'], folders, enabled: true } as never)
  vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({ chosen: [], folders, enabled: true } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  fireEvent.click(await screen.findByRole('checkbox', { name: /^notes/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(await screen.findByText(/^Saved\./)).toBeTruthy()
  expect(screen.queryByText(/can't look up notes/)).toBeNull()
})

it('keeps an unsaved folder choice when the Mac reconnects with the same listing', async () => {
  const client = setup()
  const list = vi.spyOn(client.memoryFolders!, 'list')
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  const notes = (await screen.findByText('notes')).closest('label')!.querySelector('input')!
  fireEvent.click(notes)
  expect(notes.checked).toBe(true)
  const online = (value: boolean) =>
    act(() => client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: value } })))
  online(false)
  online(true)
  expect(list).toHaveBeenCalledTimes(2)
  await act(async () => {
    await list.mock.results[1]!.value
  })
  expect(notes.checked).toBe(true)
})

it('a folder listed twice by the Mac leaves Save disabled until a tick changes', async () => {
  const client = setup()
  const folders = [{ name: 'f00', notes: 1 }]
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({ chosen: ['f00', 'f00'], folders } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  await screen.findByRole('checkbox', { name: /^f00/ })
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
})

it('does not point the owner at a Notes view: Memory is Nyx now and the app has no Notes screen', async () => {
  const client = setup()
  const folders = [{ name: 'notes', notes: 1 }]
  vi.spyOn(client.memoryFolders!, 'list').mockResolvedValue({ chosen: [], folders, enabled: false } as never)
  vi.spyOn(client.memoryFolders!, 'set').mockResolvedValue({ chosen: ['notes'], folders, enabled: true } as never)
  renderWith(<MemoryFoldersSection readOnly={false} />, client)
  fireEvent.click(await screen.findByRole('checkbox', { name: /^notes/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  const saved = await screen.findByText(/^Saved\./)
  expect(saved.textContent).not.toMatch(/Notes (show|is)/)
  expect(MEMORY_FOLDERS_TEXT.intro).not.toMatch(/as notes/)
  expect(MEMORY_ROOTS_WORDING.off).not.toMatch(/Notes/)
  expect(MEMORY_FOLDERS_TEXT.intro).toMatch(/thread sessions may look up notes/)
  expect(saved.textContent).toMatch(/Thread sessions can now look up notes/)
  expect(MEMORY_ROOTS_WORDING.off).toMatch(/thread sessions can't look up notes/)
  expect(MEMORY_ROOTS_WORDING.nestedKept).not.toMatch(/Notes/)
})
