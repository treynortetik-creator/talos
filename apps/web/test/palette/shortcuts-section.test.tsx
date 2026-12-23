// Settings lists the shortcuts, from the keymap table; the phone does not show them.
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ShortcutsSection } from '../../src/features/settings/ShortcutsSection.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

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
    expect(screen.getByRole('alert').textContent).toContain('Waiting for you')
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' })
    expect(screen.getByRole('button', { name: /Edit shortcut for Command palette/ }).textContent).toBe('⌘K')
    expect(press).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', press)
  }
})
