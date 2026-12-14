import { act, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MemoryFoldersSection } from '../../src/features/settings/MemoryFoldersSection.tsx'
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
