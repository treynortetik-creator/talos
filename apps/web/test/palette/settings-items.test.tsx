// Individual settings are found from the palette: a result opens the owning section and focuses the control.
import { cleanup, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildItems } from '../../src/features/palette/items.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { SETTINGS_INDEX, settingsLink } from '../../src/features/settings/settingsIndex.ts'
import { DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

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

describe('settings in the palette', () => {
  it('a result opens the owning section at the control', () => {
    const it = buildItems({ ...base, query: 'quiet hours', phone: false }).find((i) => i.id === 'setting-quiet-on')
    expect(it?.run).toEqual({
      type: 'act',
      act: { kind: 'nav', to: '/settings/notifications-voice?section=notifications#quiet-on' },
    })
    expect(it?.hint).toBe('Settings · Notifications')
  })
})

describe('opening a setting from a link', () => {
  it('every entry anchor is a control in its section', async () => {
    // a computer-sized window: Keyboard shortcuts is not listed on a phone
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('min-width'), media: q }))
    for (const e of SETTINGS_INDEX) {
      cleanup()
      // the rows a phone alone offers are looked for in a phone-sized window
      const phoneOnly = e.offered?.() === false
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('min-width') !== phoneOnly, media: q }))
      renderWith(<SettingsScreen />, setup({}), `${settingsLink(e)}`, '/settings/:section')
      await waitFor(() => expect(document.getElementById(e.anchor), e.anchor).not.toBeNull())
    }
  })
})
