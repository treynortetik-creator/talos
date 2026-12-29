// The Shortcut recipe itself (apps/bridge/src/share/shortcut.ts). Structure is checked everywhere; `plutil` and the real
// `shortcuts sign` only on a Mac (signing also needs TALOS_TEST_SHORTCUTS_SIGN=1: it wants an iCloud sign-in).
import { describe, expect, test } from 'bun:test'
import { buildShortcutPlist } from '../src/share/shortcut.ts'

const SECRET = `talos_share_${'B'.repeat(43)}`
const spec = { relayUrl: 'https://relay.example.com/', secret: SECRET, files: false, askForNote: true }

describe('share shortcut recipe', () => {
  test('nothing in the recipe can ask for more than untrusted Inbox data', () => {
    const xml = buildShortcutPlist({ ...spec, files: true }).toLowerCase()
    expect(xml).not.toMatch(/trusted|owner|thread/)
  })

  test('XML-escapes everything it writes', () => {
    expect(buildShortcutPlist({ ...spec, relayUrl: 'https://r.example.com/?a=1&b=<2>' })).toContain(
      'a=1&amp;b=&lt;2&gt;',
    )
  })
})
