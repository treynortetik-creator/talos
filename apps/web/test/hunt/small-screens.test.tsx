import {
  DEFAULT_THEME,
  type InboxItemT,
  Presence,
  type PresenceT,
  TALOS_TOOL_NAMES,
  TALOS_TOOL_PREFIX,
  type ThreadT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { liveActivity } from '../../src/features/curtain/logic.ts'
import { UndoStrip } from '../../src/features/inbox/undo.tsx'
import { PhoneHeader } from '../../src/features/phone/PhoneHeader.tsx'
import { loadRecent, saveRecent } from '../../src/features/thread-sessions/folders.ts'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { SIDEBAR_PREF_KEY, setSidebarCollapsed, toggleSidebar } from '../../src/features/threads/sidebarPref.ts'
import { createCapacitorPlatform } from '../../src/lib/capacitorPlatform.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { toolPhrase } from '../../src/lib/plainWords.ts'
import { getPlatform, webPlatform } from '../../src/lib/platform.ts'
import { onPresence } from '../../src/lib/socket-frames-threads.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { applyThemeTokens } from '../../src/lib/theme.ts'
import { RowErrorBoundary } from '../../src/ui/ErrorBoundary.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

/** What ThreadScreen does: keeps the row it was opened with in state and passes it to ItemSheet. */
function Host({ initial }: { initial: InboxItemT }) {
  const [item, setItem] = useState<InboxItemT | null>(initial)
  return (
    <>
      <UndoStrip />
      <ItemSheet item={item} onClose={() => setItem(null)} />
    </>
  )
}

function Boom(): never {
  throw new Error('bad frame')
}

describe('itemsheet ask', () => {
  describe('Ask from an event opened in a non-inbox thread', () => {
    it('fills the composer of the thread it navigates to', () => {
      const item = makeItem({ thread: 'work', title: 'Deploy failed' })
      const client = setup({ inbox: [item] })
      renderWith(<ItemSheet item={item} onClose={() => {}} />, client, '/t/work', '/t/:threadId')
      fireEvent.click(screen.getByRole('button', { name: /^Ask / }))
      expect(screen.getByTestId('location').textContent).toBe('/t/work')
      expect(useComposerStore.getState().prefill.work?.text ?? null).toBe('re: Deploy failed')
      expect(useComposerStore.getState().prefill.inbox?.text ?? null).toBeNull()
    })
  })
})

describe('itemsheet stale', () => {
  afterEach(() => vi.unstubAllEnvs())

  describe('thread item sheet (ItemSheet) after the item is finished elsewhere', () => {
    it('closes, and stays closed, when another device finishes the item then reopens it', async () => {
      vi.stubEnv('VITE_FAKE', '1')
      const item = makeItem({ thread: 'work', title: 'Deploy failed' })
      const client = setup({ inbox: [item] })
      renderWith(<Host initial={item} />, client)
      await screen.findByRole('dialog')
      await act(async () => client.updateInbox(item.id, { state: 'done' })) // finished on the laptop
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      await act(async () => client.updateInbox(item.id, { state: 'new' })) // undone on the laptop
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })
})

describe('phone menu dot archived', () => {
  afterEach(cleanup)

  it('the phone menu button does not claim unread messages that sit only in an archived thread', async () => {
    const client = setup()
    const [here] = client.store.getState().threads as ThreadT[]
    const old: ThreadT = {
      id: 'old',
      name: 'Old',
      kind: 'fixed',
      order: 9,
      notify: 'all',
      archived: true,
      created_at: '2026-10-28T00:00:00.000Z',
    }
    act(() => client.store.setState((s) => ({ threads: [...s.threads, old], unread: { old: 3 } })))
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <PhoneHeader thread={here as ThreadT} state={undefined} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    expect(screen.queryByTestId('phone-menu-badge')).toBeNull()
    expect(screen.getByTestId('phone-menu-button').getAttribute('aria-label')).toBe('Open menu')
  })
})

// WP6 review fix (M5): one malformed row never blanks the thread, and a top-level crash says what to do.
describe('error boundary', () => {
  describe('error boundaries', () => {
    afterEach(cleanup)

    it('a throwing row renders "Couldn\'t show this message" and its siblings survive', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      render(
        <>
          <RowErrorBoundary>
            <Boom />
          </RowErrorBoundary>
          <p>sibling</p>
        </>,
      )
      expect(screen.getByText("Couldn't show this message.")).toBeTruthy()
      expect(screen.getByText('sibling')).toBeTruthy()
    })
  })
})

describe('client', () => {
  // The suite renders without Vitest globals, so Testing Library's automatic cleanup never registers.
  afterEach(cleanup)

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

    it('falls back to the default theme when the theme is invalid', () => {
      const t = structuredClone(DEFAULT_THEME) as unknown as Record<string, Record<string, unknown>>
      t.light['--accent'] = 'url(https://example.com/x.png)'
      t.light['--bg'] = '#000000'
      applyThemeTokens(t, 'light')
      expect(root().style.getPropertyValue('--accent')).toBe(DEFAULT_THEME.light['--accent'])
      expect(root().style.getPropertyValue('--bg')).toBe(DEFAULT_THEME.light['--bg'])
      applyThemeTokens('not a theme', 'dark')
      expect(root().style.getPropertyValue('--bg')).toBe(DEFAULT_THEME.dark['--bg'])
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

describe('sidebar pref', () => {
  afterEach(() => {
    setSidebarCollapsed(false)
    vi.restoreAllMocks()
  })

  describe('sidebar preference', () => {
    it('is written to this device and removed when open again', () => {
      setSidebarCollapsed(true)
      expect(localStorage.getItem(SIDEBAR_PREF_KEY)).toBe('1')
      toggleSidebar()
      expect(localStorage.getItem(SIDEBAR_PREF_KEY)).toBeNull()
    })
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

  const TOOLS = [
    ...['Bash', 'Read', 'Grep', 'Glob', 'NotebookRead', 'LS', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
    ...['WebSearch', 'WebFetch', 'Task', 'Agent', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'ExitPlanMode'],
    ...TALOS_TOOL_NAMES.map((n) => `${TALOS_TOOL_PREFIX}${n}`),
    'mcp__claude-in-chrome__navigate',
    'mcp__talos-browser__open',
    'mcp__computer-use__screenshot',
    'mcp__zq-mail__send',
    'zq_made_up_tool',
    'constructor',
    'mcp__talos-app__toString',
  ]

  const now = (name: string) =>
    liveActivity(
      [{ seq: 1, at: '', kind: 'x', type: 'tool', toolUseId: 'a', toolName: name, input: SECRETS } as never],
      [],
    )?.text

  describe('plain words for a tool call', () => {
    it.each(TOOLS)('%s: says a fixed phrase with nothing from the call in it', (name) => {
      const said = now(name) as string
      expect(said).toBe(toolPhrase(name))
      expect(said).toMatch(/^[A-Z][A-Za-z ]+[a-z]$/)
      for (const leak of [...Object.values(SECRETS), name, ...name.split(/__|_/).filter((w) => /^zq|[A-Z]|_/.test(w))])
        if (!['Read', 'Edit', 'Write', 'Agent'].includes(leak)) expect(said).not.toContain(leak)
      expect(said).not.toMatch(/\/|\.|_|https?:|zq/)
    })
  })
})

// A presence frame reaches the store with every field the protocol gives it: one that onPresence forgets is a feature an open app
// never sees (the restart button of a disconnected agent, #2181; Schedules before that). A new field must be added to FULL here.
describe('presence fields', () => {
  const FULL: Required<PresenceT> = {
    bridge_online: true,
    last_seen: '2026-12-22T00:00:00.000Z',
    queue_depth: 2,
    features: ['schedules/1'],
    features_at: '2026-12-22T00:00:00.000Z',
    main: 'signin',
    superseded: true,
    restart_helper: true,
    new_mac: 1,
  }

  const applied = (p: PresenceT) => {
    let state: { presence?: PresenceT } = {}
    const set = (fn: (s: object) => object) => {
      state = { ...state, ...fn(state) }
    }
    onPresence({ appliedSync: { seen: false }, set } as never, p as never)
    return state.presence
  }

  it('keeps every field of presence, and drops each one the next frame lacks', () => {
    expect(Object.keys(FULL).sort()).toEqual(Object.keys(Presence.shape).sort())
    expect(applied(FULL)).toEqual(FULL)
    const bare = { bridge_online: false, last_seen: null, queue_depth: 0 }
    expect(applied(bare)).toEqual(bare)
  })
})

// "Can the system's own controls reach a clip here?" is asked of the device, not guessed from the platform name.
describe('media controls', () => {
  afterEach(() => vi.unstubAllGlobals())

  const withNavigator = (n: object) => vi.stubGlobal('navigator', n)

  describe('iPhone shell adapter', () => {
    const scope = (plugin?: object, ms = false) => {
      withNavigator(ms ? { mediaSession: { setActionHandler: () => {} } } : {})
      return { Capacitor: { Plugins: plugin ? { TalosAudio: plugin } : {} } }
    }
    it('has controls when the TalosAudio plugin can publish Now Playing', () => {
      expect(createCapacitorPlatform(scope({ setNowPlaying: async () => {} })).mediaSession.controls?.()).toBe(true)
    })
  })
})
