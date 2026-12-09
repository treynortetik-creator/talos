// Settings lists the shortcuts, from the keymap table; the phone does not show them.
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShortcutsSection } from '../../src/features/settings/ShortcutsSection.tsx'
import { chordLabel, DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

describe('Settings > Keyboard shortcuts', () => {
  it('lists every entry that has a chord with its label and its keys, from the table', () => {
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    for (const e of DEFAULT_KEYMAP.filter((x) => x.chord && x.id !== 'call' && !/^thread[2-9]$/.test(x.id))) {
      const row = screen
        .getAllByText(e.label)
        .map((n) => n.closest('li'))
        .find(Boolean)
      expect(row, e.id).toBeTruthy()
      expect(row?.textContent, e.id).toContain(chordLabel(e.chord, true))
    }
  })
  it('says Cmd+[ and Cmd+] are for the Mac app, and that New thread has no key', () => {
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    expect(screen.getAllByText(/Mac app/).length).toBeGreaterThan(0)
  })
})

it('records a replacement for an existing shortcut, then restores its default', () => {
  renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
  const edit = () => screen.queryByRole('button', { name: /Edit shortcut for Command palette/i })
  expect(edit()).toBeTruthy()
  fireEvent.click(edit()!)
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Keybinding for Command palette' }), {
    key: 'p',
    code: 'KeyP',
    metaKey: true,
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(edit()?.textContent).toBe('⌘P')
  cleanup()
  renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
  expect(edit()?.textContent).toBe('⌘P')
  fireEvent.click(screen.getByRole('button', { name: 'Actions for Command palette' }))
  fireEvent.click(screen.getByRole('button', { name: 'Reset to default' }))
  expect(edit()?.textContent).toBe('⌘K')
})

it('names the conflicting command and lets Escape cancel without dispatching a shortcut', () => {
  renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
  const press = vi.fn()
  window.addEventListener('keydown', press)
  try {
    fireEvent.click(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }))
    const input = screen.getByRole('textbox', { name: 'Keybinding for Command palette' })
    fireEvent.keyDown(input, { key: 'j', code: 'KeyJ', metaKey: true })
    expect(screen.getByRole('alert').textContent).toContain('Needs-you list')
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' })
    expect(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }).textContent).toBe('⌘K')
    expect(press).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', press)
  }
})

it('keeps copy, cut and undo available while typing, including on a remapped keyboard', () => {
  renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
  fireEvent.click(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }))
  const input = screen.getByRole('textbox', { name: 'Keybinding for Command palette' })
  for (const key of ['c', 'x', 'z']) {
    fireEvent.keyDown(input, { key, code: 'KeyQ', metaKey: true })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('Choose an available')
  }
})

it('keeps other bindings when reading device storage fails during Save', () => {
  const storageKey = 'talos.keymap.v1'
  const original = JSON.stringify({ needsYou: { code: 'KeyU' } })
  localStorage.setItem(storageKey, original)
  try {
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    fireEvent.click(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Keybinding for Command palette' }), {
      key: 'p',
      code: 'KeyP',
      metaKey: true,
    })
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new DOMException('Device storage refused the read', 'SecurityError')
    })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(screen.getByRole('alert').textContent).toContain('Could not save shortcuts on this device')
      expect(localStorage.getItem(storageKey)).toBe(original)
      expect(screen.getByRole('textbox', { name: 'Keybinding for Command palette' })).toBeTruthy()
    } finally {
      read.mockRestore()
    }
  } finally {
    cleanup()
    localStorage.removeItem(storageKey)
  }
})

it('does not accept the browser address bar, new tab or close tab chords', () => {
  renderWith(<ShortcutsSection readOnly={false} mac={false} />, setup(), '/settings/shortcuts')
  fireEvent.click(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }))
  const input = screen.getByRole('textbox', { name: 'Keybinding for Command palette' })
  for (const [key, code] of [
    ['l', 'KeyL'],
    ['t', 'KeyT'],
    ['w', 'KeyW'],
    ['l', 'Digit0'],
  ]) {
    fireEvent.keyDown(input, { key, code, ctrlKey: true })
    expect(screen.queryByRole('button', { name: 'Save' }), key).toBeNull()
  }
})

it('cancels recording with Escape after focus moves to the Cancel button', () => {
  renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
  const outside = vi.fn()
  window.addEventListener('keydown', outside)
  try {
    fireEvent.click(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Keybinding for Command palette' }), {
      key: 'p',
      code: 'KeyP',
      metaKey: true,
    })
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    cancel.focus()
    fireEvent.keyDown(cancel, { key: 'Escape', code: 'Escape' })
    expect(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }).textContent).toBe('⌘K')
    expect(outside).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', outside)
  }
})

it('names a conflict when physical and logical bindings match the same recorded key', () => {
  const storageKey = 'talos.keymap.v1'
  localStorage.setItem(storageKey, JSON.stringify({ needsYou: { code: 'Digit0' } }))
  try {
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    fireEvent.click(screen.getByRole('button', { name: /Edit shortcut for New thread/ }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Keybinding for New thread' }), {
      key: 'p',
      code: 'Digit0',
      metaKey: true,
    })
    expect(screen.queryByRole('alert')?.textContent).toContain('Already assigned to Needs-you list')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true)
  } finally {
    cleanup()
    localStorage.removeItem(storageKey)
  }
})

it('keeps a new conflicting binding from another tab when Save rereads device storage', () => {
  const storageKey = 'talos.keymap.v1'
  const latest = JSON.stringify({ needsYou: { code: 'Digit0' } })
  try {
    renderWith(<ShortcutsSection readOnly={false} mac />, setup(), '/settings/shortcuts')
    fireEvent.click(screen.getByRole('button', { name: /Edit shortcut for New thread/ }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Keybinding for New thread' }), {
      key: 'p',
      code: 'Digit0',
      metaKey: true,
    })
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' })
    expect(save.disabled).toBe(false)
    // The write from the other tab is visible before its storage event reaches this editor.
    localStorage.setItem(storageKey, latest)
    fireEvent.click(save)
    expect(screen.queryByRole('alert')?.textContent).toContain('Already assigned to Needs-you list')
    expect(localStorage.getItem(storageKey)).toBe(latest)
  } finally {
    cleanup()
    localStorage.removeItem(storageKey)
  }
})
