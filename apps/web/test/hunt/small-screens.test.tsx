import { DEFAULT_THEME } from '@talos-app/protocol'
import { beforeEach, describe, expect, it } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { liveActivity } from '../../src/features/curtain/logic.ts'
import { loadRecent, saveRecent } from '../../src/features/thread-sessions/folders.ts'
import { getPlatform, webPlatform } from '../../src/lib/platform.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { applyThemeTokens } from '../../src/lib/theme.ts'

describe('client', () => {
  describe('platform adapter', () => {
    it('openExternal refuses non-http(s) URLs', () => {
      expect(webPlatform.openExternal('javascript:alert(1)')).toBe(false)
      expect(webPlatform.openExternal('data:text/html,hi')).toBe(false)
      expect(getPlatform()).toBe(webPlatform)
    })
  })
})

describe('theme apply', () => {
  const root = () => document.documentElement
  beforeEach(() => root().removeAttribute('style'))

  describe('applyThemeTokens', () => {
    it('never sets a name outside the allowlist, even from a hand-built object', () => {
      const t = structuredClone(DEFAULT_THEME) as unknown as Record<string, Record<string, unknown>>
      t.light['--pattern-meander'] = 'url(https://example.com/x.svg)'
      t.light['--evil'] = '#000000'
      applyThemeTokens(t, 'light')
      expect(root().style.getPropertyValue('--pattern-meander')).toBe('')
      expect(root().style.getPropertyValue('--evil')).toBe('')
      expect(root().style.getPropertyValue('--accent')).toBe(DEFAULT_THEME.light['--accent'])
    })
  })
})

describe('signout recent folders', () => {
  it('sign-out forgets the Mac folder paths kept as recent-folder chips', async () => {
    saveRecent(['/Users/alex/projects/example'])
    await clearLocalData(createMemoryStorage())
    expect(loadRecent()).toEqual([])
  })
})

// What the owner reads while the agent works: a fixed phrase, never the command, path, address or tool name behind the call.
describe('plain words', () => {
  const SECRETS = {
    command: 'rm -rf build && curl https://example.test/x',
    file_path: '/home/alex/notes/taxes.txt',
    path: '/home/alex/notes',
    pattern: 'TODO|FIXME',
    url: 'https://example.test/page?q=1',
    query: 'flights to Oslo',
    description: 'zq-description',
    prompt: 'zq-prompt',
  }

  const TOOLS = ['Bash', 'mcp__zq-mail__send', 'constructor']
  const now = (name: string) =>
    liveActivity(
      [{ seq: 1, at: '', kind: 'x', type: 'tool', toolUseId: 'a', toolName: name, input: SECRETS } as never],
      [],
    )?.text

  describe('plain words for a tool call', () => {
    it.each(TOOLS)('%s: says a fixed phrase with nothing from the call in it', (name) => {
      const said = now(name) as string
      expect(said).toBeTruthy()
      for (const leak of [...Object.values(SECRETS), name]) expect(said).not.toContain(leak)
    })
  })
})
