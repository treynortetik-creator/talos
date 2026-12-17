// Individual settings are found from the palette: a result opens the owning section and focuses the control.
import { t } from '@talos-app/testkit'
import { cleanup, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { buildItems } from '../../src/features/palette/items.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { SETTINGS_INDEX, settingsLink } from '../../src/features/settings/settingsIndex.ts'
import { DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
import { setTextSize, setTheme } from '../../src/lib/theme.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const base = {
  mode: 'palette' as const,
  keymap: DEFAULT_KEYMAP,
  macApp: false,
  mac: true,
  showKeys: true,
  threads: [],
  cards: [],
  currentThreadId: null,
  commands: [],
  hasSession: false,
  hasSidebar: false,
}
const labels = (query: string, over: { phone?: boolean } = {}) =>
  buildItems({ ...base, query, phone: over.phone ?? false }).map((i) => i.label)

describe('settings in the palette', () => {
  it('finds a setting by its name or by a word people use for it', () => {
    expect(labels('quiet')).toContain('Quiet hours')
    expect(labels('beep')).toContain('Chat sounds')
    expect(labels('font')).toContain('Code font and size')
  })
  it('lists no settings until the owner types something', () => {
    expect(buildItems({ ...base, query: '', phone: false }).some((i) => i.id.startsWith('setting-'))).toBe(false)
  })
  it('a result opens the owning section at the control', () => {
    const it = buildItems({ ...base, query: 'quiet hours', phone: false }).find((i) => i.id === 'setting-quiet-on')
    expect(it?.run).toEqual({
      type: 'act',
      act: { kind: 'nav', to: '/settings/notifications-voice?section=notifications#quiet-on' },
    })
    expect(it?.hint).toBe('Settings · Notifications')
  })
  it('hides a setting that is not on this device', () => {
    expect(labels('seasonal', { phone: false })).toContain('Seasonal looks')
    expect(labels('seasonal', { phone: true })).not.toContain('Seasonal looks')
  })
  it('hides a setting whose control is not offered even on this device', () => {
    const e = SETTINGS_INDEX.find((x) => x.anchor === 'seasonal-looks')
    if (!e) throw new Error('entry missing')
    const was = e.offered
    e.offered = () => false
    try {
      expect(labels('seasonal', { phone: false })).not.toContain('Seasonal looks')
    } finally {
      e.offered = was
    }
  })
  it('every entry points at a section the settings screen has', () => {
    for (const s of SETTINGS_INDEX) expect(settingsLink(s)).toMatch(/^\/settings\/[a-z-]+\?section=[a-z-]+#[a-z-]+$/)
  })
})

describe('opening a setting from a link', () => {
  it('focuses the control', async () => {
    const client = setup({})
    renderWith(
      <SettingsScreen />,
      client,
      '/settings/notifications-voice?section=notifications#chat-sounds',
      '/settings/:section',
    )
    await waitFor(() => expect(document.activeElement?.id).toBe('chat-sounds'))
  })
  it('does not take over a link that is not one of the palette anchors', async () => {
    Element.prototype.scrollIntoView = () => {}
    renderWith(<SettingsScreen />, setup({}), '/settings/account#devices', '/settings/:section')
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: a negative wait, focus must not move
    expect(document.activeElement).toBe(document.body)
  })
  it('focuses the selected option of a radio group, not the first', async () => {
    setTheme('dark')
    setTextSize('large')
    Element.prototype.scrollIntoView = () => {}
    renderWith(<SettingsScreen />, setup({}), '/settings/appearance?section=appearance#theme', '/settings/:section')
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Dark'))
    cleanup()
    renderWith(<SettingsScreen />, setup({}), '/settings/appearance?section=appearance#text-size', '/settings/:section')
    await waitFor(() => {
      const a = document.activeElement as HTMLInputElement
      expect(a.type).toBe('radio')
      expect(a.checked).toBe(true)
    })
    setTheme('system')
    setTextSize('default')
  })
  it('every entry anchor is a control in its section', async () => {
    for (const e of SETTINGS_INDEX) {
      cleanup()
      renderWith(<SettingsScreen />, setup({}), `${settingsLink(e)}`, '/settings/:section')
      await waitFor(() => expect(document.getElementById(e.anchor), e.anchor).not.toBeNull())
    }
  })
})
