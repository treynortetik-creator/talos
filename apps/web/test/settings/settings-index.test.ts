// The search and the palette find only what SETTINGS_INDEX lists, so a setting left out of it can't be found. Reads the pages'
// source instead of drawing them: every switch, choice and box on a Settings page needs an id that has an entry.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEV_ROWS, MAC_SETTINGS_ROWS } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { SETTING_ANCHORS, SETTINGS_INDEX, searchSettings } from '../../src/features/settings/settingsIndex.ts'

const FEATURES = join(import.meta.dirname, '../../src/features')
const own = readdirSync(join(FEATURES, 'settings')).filter((f) => f.endsWith('.tsx') && f !== 'SettingsSearch.tsx')
const PAGES = [
  ...own.map((f) => `settings/${f}`),
  ...['AgentRecover', 'AgentSettingsSection', 'SetupAgent'].map((f) => `agent-config/${f}.tsx`),
  ...['HealthScreen', 'PermissionRelaySwitch'].map((f) => `health/${f}.tsx`),
  ...['IntegrationsHub', 'WorkWording'].map((f) => `integrations/${f}.tsx`),
  ...['FollowRow', 'NativePushRow'].map((f) => `pwa/${f}.tsx`),
  ...['OfferedModels', 'SessionPanel', 'SupportedModels'].map((f) => `session/${f}.tsx`),
  'drive/DrivingRow.tsx',
  'look/LookRow.tsx',
  'share/ShareSettings.tsx',
  'spoken-replies/index.tsx',
  'thread-sessions/ThreadSessionsSection.tsx',
  'voice-local/VoiceOnThisMac.tsx',
]

/** Controls that are found by another entry: part of that setting. */
const PART_OF: Record<string, string> = {
  'ThemePicker.tsx Color theme': 'colour-theme',
  'AgentSettingsSection.tsx {id}': 'timezone', // drawn by a Field, which has the id
  'MediaRetentionSection.tsx {id}': 'media-keep', // drawn by a KeepRow, which has the id
  'DeveloperSection.tsx {id}': 'dev-thread_fence', // one per DEV_ROWS row, each with its own entry
  'OtherAgentsSection.tsx The code from the page': 'gemini',
  'sections.tsx Quiet hours start': 'quiet-on',
  'sections.tsx Quiet hours end': 'quiet-on',
  'sections.tsx Code size': 'code-font',
  'ShareSettings.tsx share-files-l': 'share-name',
  'VoiceOnThisMac.tsx voice-local-voice': 'voice-on-mac',
  'VoiceOnThisMac.tsx voice-local-engine': 'voice-on-mac',
  'MemoryFoldersSection.tsx checkbox': 'the page itself',
  'ShortcutsSection.tsx Keybinding for ': 'the page itself',
}

it('every setting on a Settings page has an entry, every entry is on a page, and everyday words find it', () => {
  const source = PAGES.map((f) => [f.split('/').at(-1), readFileSync(join(FEATURES, f), 'utf8')] as const)
  const missing = source.flatMap(([file, text]) =>
    [
      ...text.matchAll(
        /<(?:Switch|select|Input|input|Textarea|textarea|KeepRow|Field|div role="radiogroup"|div id="[\w-]+" role="radiogroup")(?=[\s>])(?:=>|[^>])*>/g,
      ),
    ]
      .map((m) => m[0])
      // the choices inside a radiogroup, which has the id
      .filter((tag) => !tag.includes('type="radio"'))
      .map((tag) => {
        const at = (name: string) => new RegExp(`\\s${name}=(?:"|{\`)([^"\`$]+)`).exec(tag)?.[1]
        return (
          at('id') ??
          /\sid=(\{[^}]+\}?`?\}?)/.exec(tag)?.[1] ??
          at('aria-label') ??
          at('aria-labelledby') ??
          at('type') ??
          tag
        )
      })
      .filter((id) => !SETTING_ANCHORS.has(id) && !PART_OF[`${file} ${id}`])
      .map((id) => `${file} ${id}`),
  )
  expect(missing, 'add these to PAGES in settingsIndex.ts').toEqual([])

  const all = source.map(([, text]) => text).join('\n')
  const drawn = new Set([
    ...[...all.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]),
    ...DEV_ROWS.map((r) => `dev-${r.key}`),
    'agent-tools',
    ...MAC_SETTINGS_ROWS.map((r) => `mac-${r.id}`), // drawn from the same list
  ])
  const missingAnchors = [...SETTING_ANCHORS].filter((a) => !drawn.has(a))
  expect(missingAnchors, 'entries that open nothing').toEqual([])

  const finds = (q: string) =>
    searchSettings(SETTINGS_INDEX, q)
      .slice(0, 3)
      .map((e) => e.label)
  expect(finds('screen sharing')).toContain('Hide private details')
  expect(finds('sound')).toContain('Chat sounds')
  expect(finds('dark')).toContain('Theme')
  expect(finds('colour')).toContain('Color theme')
  expect(finds('sign out')).toContain('Sign out of this device')
  expect(finds('phone')).toContain('Connect a phone')
  expect(finds('sourdough')).toEqual([])
})
