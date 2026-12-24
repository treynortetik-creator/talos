// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SwitchMacRow } from '../../src/features/settings/SwitchMacRow.tsx'

afterEach(cleanup)

const shell = (plugin: Record<string, () => Promise<unknown>>) => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosRelay: plugin } },
})

it("opens the iPhone app's own list of Macs and tells it nothing", async () => {
  const openMacs = vi.fn(async () => undefined)
  const macInfo = async () => ({ name: 'Mac', several: true })
  render(<SwitchMacRow scope={shell({ macInfo, openMacs })} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Your Macs' }))
  await waitFor(() => expect(openMacs).toHaveBeenCalledOnce())
  expect(openMacs).toHaveBeenCalledWith()
})

it('shows no button in an app that has only the old scanner, whose scan would erase the paired Mac', async () => {
  const openAddRelay = vi.fn(async () => undefined)
  const { container } = render(<SwitchMacRow scope={shell({ openAddRelay })} />)
  await new Promise((r) => setTimeout(r, 0))
  expect(container.innerHTML).toBe('')
  expect(openAddRelay).not.toHaveBeenCalled()
})
