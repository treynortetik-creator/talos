// Settings > Appearance > "Restore this device's defaults": lists what differs, disabled when nothing does, and puts it all back.
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RestoreDeviceDefaults } from '../../src/features/settings/RestoreDeviceDefaults.tsx'
import { getChatWidth } from '../../src/lib/chatWidth.ts'
import { changedDevicePrefs, restoreDevicePrefs } from '../../src/lib/devicePrefs.ts'
import { getCodeSize, getTextSize, getTheme } from '../../src/lib/theme.ts'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  localStorage.clear()
  document.documentElement.removeAttribute('style')
})

describe('registry', () => {
  it('restores the defaults, repaints, and tells other readers', () => {
    localStorage.setItem('talos-text-size', 'largest')
    localStorage.setItem('talos-theme', 'dark')
    localStorage.setItem('talos-code-size', '18')
    localStorage.setItem('talos-chat-width', 'full')
    localStorage.setItem('talos-sidebar-collapsed', '1')
    const heard: string[] = []
    const on = (e: Event) => heard.push((e as StorageEvent).key ?? 'all')
    window.addEventListener('storage', on)
    const keymap = vi.fn()
    window.addEventListener('keymap:changed', keymap)
    act(() => restoreDevicePrefs())
    window.removeEventListener('storage', on)
    window.removeEventListener('keymap:changed', keymap)
    expect(getTextSize()).toBe('default')
    expect(getTheme()).toBe('system')
    expect(getCodeSize()).toBe(12)
    expect(getChatWidth()).toBe('comfortable')
    expect(localStorage.getItem('talos-sidebar-collapsed')).toBeNull()
    expect(heard).toContain('talos-sidebar-collapsed')
    expect(keymap).toHaveBeenCalled()
    expect(changedDevicePrefs()).toEqual([])
    expect(document.documentElement.style.fontSize).toBe('')
  })
  it('leaves keys that are not preferences alone', () => {
    localStorage.setItem('talos-device-key', 'secret')
    localStorage.setItem('talos-theme', 'dark')
    act(() => restoreDevicePrefs())
    expect(localStorage.getItem('talos-device-key')).toBe('secret')
  })
})

describe('the button', () => {
  it('asks first, listing what will change, and restores on confirm', async () => {
    localStorage.setItem('talos-text-size', 'large')
    localStorage.setItem('talos-code-size', '16')
    render(<RestoreDeviceDefaults />)
    await userEvent.click(screen.getByRole('button', { name: /Restore this device/ }))
    const dlg = screen.getByRole('dialog')
    expect(within(dlg).getByText('Text size')).toBeTruthy()
    expect(within(dlg).getByText('Code size')).toBeTruthy()
    expect(getTextSize()).toBe('large') // nothing yet
    await userEvent.click(within(dlg).getByRole('button', { name: 'Restore defaults' }))
    expect(getTextSize()).toBe('default')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
