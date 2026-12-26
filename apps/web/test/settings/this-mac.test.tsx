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

it('This Mac, its rows and their search results show only when the Mac app says it answers for them', () => {
  for (const [features, there] of [
    ['modal-view', false], // a Mac app older than this page
    ['modal-view,mac-settings', true],
  ] as const) {
    const posted = open(features)
    expect(screen.queryAllByRole('link', { name: /^This Mac/ })).toHaveLength(there ? 1 : 0)
    expect(screen.queryAllByRole('switch', { name: 'Show Talos in the Dock' })).toHaveLength(there ? 1 : 0)
    expect(JSON.stringify(posted).includes('mac-settings/1')).toBe(there)
    expect(posted.some((m) => String(m.type).startsWith('mac_settings'))).toBe(there)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'dock' } })
    expect(screen.queryAllByRole('link', { name: /Show Talos in the Dock/ })).toHaveLength(there ? 1 : 0)
  }
})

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
  expect(marked.join()).toBe(
    'open_at_login,auto_update,start_session_on_launch,auto_restart,keep_working,unstick_main,sdk_default',
  )
})

it('an agent the person stopped on this Mac is off and not disconnected, and the notice leads to Start', () => {
  const { client, door } = open('mac-settings')
  const say = (stopped: boolean) => act(() => void door.receive(JSON.stringify({ type: 'mac_agent_now', stopped })))
  act(() => client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: false, restart_helper: true } })))
  expect(screen.getByText('Your agent is disconnected.')).toBeTruthy()
  say(true)
  expect(screen.queryByText('Your agent is disconnected.')).toBeNull()
  expect(screen.getByText('Your agent is off. You stopped it.')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Start' }).getAttribute('href')).toContain('section=mac-agent')
  say(false)
})

it("Tab onto the Mac's part goes on into it, once, and getting the focus back does not", async () => {
  const box = { left: 0, top: 0, right: 600, bottom: 300, width: 600, height: 300, x: 0, y: 0 } as DOMRect
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(box)
  const posted = open('mac-settings', 'mac-setup')
  const place = document.querySelector('[data-mac-native]') as HTMLElement
  await vi.waitFor(() => expect(place.tabIndex).toBe(0))
  const entered = () => posted.filter((m) => m.enter === true).length
  fireEvent.keyDown(document.body, { key: 'Tab' })
  await new Promise((r) => setTimeout(r, 5)) // WebKit moves the focus after the key's own turn
  place.focus()
  await vi.waitFor(() => expect(entered()).toBe(1))
  place.blur()
  place.focus()
  await new Promise((r) => requestAnimationFrame(() => r(0)))
  expect(entered()).toBe(1)
  vi.restoreAllMocks()
})
