import { MAC_SETTING_KEYS } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { attachShell } from '../../src/features/native/attach.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { installShell } from '../../src/lib/native/shell.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function open(tab: string) {
  cleanup()
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  const posted: Array<Record<string, unknown>> = []
  const scope: Record<string, unknown> = {
    navigator: { userAgent: 'Mozilla TalosDesktop/1 TalosFeatures/mac-settings' },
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
  return posted
}

it('the rows that need a person at the Mac send the change inside the marked click', async () => {
  const marked = new Set<string | null>()
  for (const tab of ['mac-general', 'mac-agent']) {
    const posted = open(tab)
    if (tab === 'mac-general') {
      fireEvent.click(await screen.findByLabelText(/^Keep my Mac awake/))
      const option = screen.getByText('Always while plugged in')
      expect(option.getAttribute('data-talos-setting')).toBe('keep_awake_on_ac')
      fireEvent.click(option)
      expect(posted.at(-1)).toMatchObject({ type: 'mac_settings_set', key: 'keep_awake_on_ac', value: true })
    }
    for (const el of document.querySelectorAll('[data-talos-setting]')) {
      const key = el.getAttribute('data-talos-setting')
      expect(el.closest(`#mac-${key}`)).not.toBeNull()
      fireEvent.click(el) // nothing is waited for: later, the Mac could not tell whose click it was
      expect(posted.at(-1)).toMatchObject({ type: 'mac_settings_set', key, value: true })
      marked.add(key)
    }
  }
  const switches =
    'open_at_login auto_update start_session_on_launch auto_restart keep_working unstick_main sdk_default own_check'
  expect(marked).toEqual(new Set(switches.split(' ')))
})
