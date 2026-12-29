import { MAC_SETTING_KEYS } from '@talos-app/protocol'
import { act, cleanup, fireEvent } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { attachShell } from '../../src/features/native/attach.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { installShell } from '../../src/lib/native/shell.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** Settings → This Mac in the window of a Mac app with these features; every row it has is off. */
function open(features: string, tab = 'mac-general') {
  cleanup()
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  const posted: Array<Record<string, unknown>> = []
  const scope: Record<string, unknown> = {
    navigator: { userAgent: `Mozilla TalosDesktop/1 TalosFeatures/${features}` },
    webkit: { messageHandlers: { talos: { postMessage: (m: never) => posted.push(m) } } },
  }
  scope.top = scope
  const client = setup()
  attachShell(installShell(scope) as NonNullable<ReturnType<typeof installShell>>, client)
  renderWith(<SettingsScreen />, client, `/settings/this-mac?section=${tab}`, '/settings/:section?')
  const value = (key: string) =>
    key === 'character_size' ? 'mini' : key === 'quit_shortcut' ? 'hold' : key === 'notify_thread' ? null : false
  const rows = MAC_SETTING_KEYS.map((key) => ({ key, value: value(key), locked: null, note: null }))
  const door = scope.talosNative as { receive(raw: string): boolean }
  act(() => void door.receive(JSON.stringify({ type: 'mac_settings', rev: 1, rows })))
  return Object.assign(posted, { client, door })
}

it('only the seven rows that need a person at the Mac carry its mark, and their change leaves inside the click', () => {
  const marked = ['mac-general', 'mac-agent'].flatMap((tab) => {
    const posted = open('mac-settings', tab)
    return [...document.querySelectorAll('[data-talos-setting]')].map((el) => {
      const key = el.getAttribute('data-talos-setting')
      expect(el.closest(`#mac-${key}`)).not.toBeNull()
      fireEvent.click(el) // nothing is waited for: later, the Mac could not tell whose click it was
      expect(posted.at(-1)).toMatchObject({ type: 'mac_settings_set', key, value: true })
      return key
    })
  })
  expect(new Set(marked)).toEqual(
    new Set([
      'open_at_login',
      'auto_update',
      'start_session_on_launch',
      'auto_restart',
      'keep_working',
      'unstick_main',
      'sdk_default',
    ]),
  )
})
