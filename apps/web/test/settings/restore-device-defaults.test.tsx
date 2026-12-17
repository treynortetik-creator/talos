// Settings > Appearance > "Restore this device's defaults": lists what differs, disabled when nothing does, and puts it all back.
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLook, setLook } from '../../src/features/look/lookPref.ts'
import { RestoreDeviceDefaults } from '../../src/features/settings/RestoreDeviceDefaults.tsx'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { getAudioState } from '../../src/features/threads/audioPlayer.ts'
import { saveSpeed } from '../../src/features/threads/speed.ts'
import { getChatWidth } from '../../src/lib/chatWidth.ts'
import { changedDevicePrefs, DEVICE_PREFS, restoreDevicePrefs } from '../../src/lib/devicePrefs.ts'
import { chatSoundsOn, setChatSounds, useChatSounds } from '../../src/lib/platform.ts'
import { getCodeSize, getTextSize, getTheme, setCodeFont } from '../../src/lib/theme.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  localStorage.clear()
  document.documentElement.removeAttribute('style')
})

describe('registry', () => {
  it('lists nothing changed on a fresh device', () => {
    expect(changedDevicePrefs()).toEqual([])
  })
  it('names each changed setting, in plain words', () => {
    localStorage.setItem('talos-text-size', 'large')
    localStorage.setItem('talos-theme', 'dark')
    expect(changedDevicePrefs().map((p) => p.label)).toEqual(['Light or dark', 'Text size'])
  })
  it('counts a key holding the default as unchanged', () => {
    localStorage.setItem('talos-favorite-models', '[]')
    localStorage.setItem('talos.keymap.v1', '{}')
    expect(changedDevicePrefs()).toEqual([])
  })
  it('has one entry per key, each with a label', () => {
    const keys = DEVICE_PREFS.map((p) => p.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const p of DEVICE_PREFS) expect(p.label.length).toBeGreaterThan(2)
  })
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
  it('is disabled when nothing has changed', () => {
    render(<RestoreDeviceDefaults />)
    expect(screen.getByRole('button', { name: /Restore this device/ }).getAttribute('aria-disabled')).toBe('true')
  })
  it('wakes up when another control changes a preference, with no focus or hover on it', async () => {
    render(<RestoreDeviceDefaults />)
    act(() => setCodeFont('menlo'))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Restore this device/ }).getAttribute('aria-disabled')).toBeNull(),
    )
    expect(screen.getByText(/1 setting differs/)).toBeTruthy()
  })
  it('does not poll storage on a timer', () => {
    const spy = vi.spyOn(window, 'setInterval')
    render(<RestoreDeviceDefaults />)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
  it('looks disabled when nothing has changed, not only announces it', () => {
    render(<RestoreDeviceDefaults />)
    expect(screen.getByRole('button', { name: /Restore this device/ }).className).toContain('aria-disabled:opacity-50')
  })
  it('stops listening to storage when it unmounts', () => {
    const before = Storage.prototype.setItem
    const { unmount } = render(<RestoreDeviceDefaults />)
    unmount()
    expect(Storage.prototype.setItem).toBe(before)
  })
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
  it('Cancel changes nothing', async () => {
    localStorage.setItem('talos-text-size', 'large')
    render(<RestoreDeviceDefaults />)
    await userEvent.click(screen.getByRole('button', { name: /Restore this device/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(getTextSize()).toBe('large')
  })
})

describe('a stored value the reader treats as the default is not a change', () => {
  it.each([
    ['talos-look', 'sepia'],
    ['talos-chat-width', 'enormous'],
    ['talos-text-size', 'huge'],
    ['talos-theme', 'blue'],
    ['talos-code-font', 'comic'],
    ['talos-code-size', '99'],
    ['talos-icon-tile', 'purple'],
    ['talos.audio.speed', '3'],
  ])('%s = %s', (key, value) => {
    localStorage.setItem(key, value)
    expect(changedDevicePrefs()).toEqual([])
  })
})

describe('every restored key is heard by its own reader', () => {
  it('thread switch look', () => {
    act(() => setLook('plain'))
    act(() => restoreDevicePrefs())
    expect(getLook()).toBe('amphora')
  })
  it('audio speed', () => {
    saveSpeed(1.5)
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'talos.audio.speed' })))
    expect(getAudioState().speed).toBe(1.5)
    act(() => restoreDevicePrefs())
    expect(getAudioState().speed).toBe(1)
  })
  it('chat sounds', () => {
    const { result } = renderHook(() => useChatSounds())
    act(() => setChatSounds(true))
    expect(result.current).toBe(true)
    act(() => restoreDevicePrefs())
    expect(chatSoundsOn()).toBe(false)
    expect(result.current).toBe(false)
  })
  it('a stored default for the icon tile or seasonal looks is not a change', () => {
    localStorage.setItem('talos-icon-tile', 'terracotta')
    localStorage.setItem('talos-seasonal-looks', 'on')
    expect(changedDevicePrefs()).toEqual([])
    localStorage.setItem('talos-icon-tile', 'cream')
    localStorage.setItem('talos-seasonal-looks', 'off')
    expect(changedDevicePrefs().map((p) => p.label)).toEqual(['Icon tiles', 'Seasonal looks'])
  })
})

describe('the focus fallback', () => {
  it('the Appearance heading can take focus', () => {
    renderWith(<AppearanceSection readOnly={false} />, setup({}), '/')
    const h = document.getElementById('appearance') as HTMLElement
    h.focus()
    expect(document.activeElement).toBe(h)
  })
})
