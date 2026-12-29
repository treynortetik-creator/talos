import { composePermissionCard, type MessageT, type WorkersStatusT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHome } from '../../src/features/home/groups.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { useNativePush } from '../../src/features/pwa/nativePush.ts'
import { usePushState } from '../../src/features/pwa/push.ts'
import { ThreadRowMenu } from '../../src/features/threads/ThreadRowMenu.tsx'
import type { TalosClient } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'
import { AppErrorBoundary, CHUNK_RELOAD_FLAG, pageReload } from '../../src/ui/ErrorBoundary.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

function Boom({ msg }: { msg: string }): never {
  throw new Error(msg)
}

function Row({ client }: { client: TalosClient }) {
  const thread = client.store.getState().threads.find((t) => t.id === 'general')
  if (!thread) throw new Error('no general thread')
  return (
    <ThreadRowMenu thread={thread} swipe>
      <span>row</span>
    </ThreadRowMenu>
  )
}

// A tool-permission row in Needs you / Done is in plain words: the call and its result stay on the card.
describe('home permission rows', () => {
  const perm = (id: string, command: string, over: Record<string, unknown> = {}) => ({
    ...composePermissionCard({
      request: {
        request_id: id,
        tool_name: 'Bash',
        description: '',
        input_preview: JSON.stringify({ command }),
      },
      card_id: `c_01JBF3V7Q8K2M4N6P8R0S2T4E${id}`,
      thread_id: 'general',
      now: Date.now(),
      client_version: '2.1.312',
    }),
    ...over,
  })

  describe('permission rows on Home', () => {
    it('a pending row asks in words, with the warning of its card, and never shows the command', () => {
      const c = perm('aaaaa', 'rm /tmp/r23-b.txt')
      renderWith(<HomeScreen />, setup({ cards: [c] }))
      const row = screen.getByText('Delete a file?').closest('li') as HTMLElement
      expect(row.textContent).toContain("Deletes files. Can't be undone.")
      expect(row.textContent).not.toContain('r23-b')
    })

    it('a call that may have gone through keeps the warning to check first', () => {
      const text = 'The app took too long to answer. It may still have gone through, so check before you try again.'
      const at = new Date().toISOString()
      const c = perm('ddddd', 'x', {
        kind: 'app_action',
        state: 'failed',
        result: { ok: false, text, at, ran: 'unknown' },
      })
      renderWith(<HomeScreen />, setup({ cards: [c] }))
      expect(document.body.textContent).toContain('check before you try again')
    })
  })
})

// R2: small daily fixes on Home, Search, Inbox and agent text (audit D28, D29, D20, D19, D27, D34).
describe('home search reading', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
    sessionStorage.clear()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    usePhonePanel.setState({ open: null, path: '', thread: null })
    usePushState.setState({ permission: 'default', busy: false, message: null })
    useNativePush.setState({ view: { kind: 'hidden' }, busy: false, note: null })
  })

  // ---- D27 ----
  describe('D27: one automatic reload on a stale chunk', () => {
    const chunk = 'Failed to fetch dynamically imported module: /assets/x.js'

    it('reloads once, then falls back to the New version screen without looping', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
      render(
        <AppErrorBoundary>
          <Boom msg={chunk} />
        </AppErrorBoundary>,
      )
      expect(reload).toHaveBeenCalledTimes(1)
      expect(Number(sessionStorage.getItem(CHUNK_RELOAD_FLAG))).toBeGreaterThan(0)
      cleanup()
      render(
        <AppErrorBoundary>
          <Boom msg={chunk} />
        </AppErrorBoundary>,
      )
      expect(reload).toHaveBeenCalledTimes(1)
      expect(screen.getByText('New version available')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
      expect(reload).toHaveBeenCalledTimes(2) // the manual button still works
    })
  })

  // ---- D34 ----
  describe('D34: images in agent text become link chips', () => {
    const dom = (src: string) => new DOMParser().parseFromString(renderMarkdown(src), 'text/html')

    it('a tracking pixel with no alt still shows as a chip and loads nothing', () => {
      const d = dom('![](https://t.example.com/p.gif?u=1)')
      expect(d.querySelector('img')).toBeNull()
      expect(d.querySelector('a.md-image-chip')?.textContent).toBe('Image: open')
    })

    it('a hostile or non-http image source gets no href', () => {
      for (const src of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'file:///etc/passwd']) {
        const d = dom(`![x](${src})`)
        expect(d.querySelector('img')).toBeNull()
        const href = d.querySelector('a')?.getAttribute('href') ?? null
        expect(href === null || /^https?:/i.test(href)).toBe(true)
        expect(href ?? '').not.toMatch(/javascript|data:|file:/i)
      }
    })
  })
})

// #2337: a row's menu marks read what was there when the menu opened, never a message that arrived while it was open.
// Both menus (Home's "Mark done", the thread row's "Mark read"), and what the real client then leaves on the badge.
describe('menu read mark', () => {
  const at = '2026-10-28T15:00:00.000Z'
  const msg = (seq: number, text: string): MessageT => ({
    id: `m_01JBF3V7Q8K2M4N6P8R0S2T${seq}`,
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text,
    format: 'markdown',
    attachments: [],
    via: 'app',
    created_at: at,
    seq,
  })
  const old = msg(500, 'Old news')
  const fresh = msg(501, 'Server is down')

  function seeded(unread: number) {
    const client = setup()
    client.store.setState((s) => ({
      cards: [],
      statuses: {},
      unread: { general: unread },
      messages: { ...s.messages, general: [old] },
      lastSeq: 500,
    }))
    return client
  }
  const arrives = (client: TalosClient, unread: number) =>
    act(() =>
      client.store.setState((s) => ({
        unread: { general: unread },
        messages: { ...s.messages, general: [old, fresh] },
        lastSeq: 501,
      })),
    )
  const openRowMenu = () => fireEvent.contextMenu(screen.getByTestId('menu-wrap-general'))

  describe('the mark each menu sends', () => {
    it('thread row: Mark read covers what was there when the menu opened, and a menu opened again covers the rest', async () => {
      const client = seeded(1)
      client.markThreadRead = vi.fn(() => true)
      renderWith(<Row client={client} />, client)
      openRowMenu()
      arrives(client, 2)
      fireEvent.click(screen.getByTestId('row-read'))
      expect(client.markThreadRead).toHaveBeenLastCalledWith('general', 500, { needConnection: true, unreadThen: 1 })
      await waitFor(() => expect(screen.queryByTestId('row-menu')).toBeNull())
      openRowMenu()
      fireEvent.click(screen.getByTestId('row-read'))
      expect(client.markThreadRead).toHaveBeenLastCalledWith('general', 501, { needConnection: true, unreadThen: 2 })
    })
  })
})

// #1963: a thread that waits on the owner with no approval card is listed under Needs you, with its reason, and the one
// count behind Home's tab is the count the nav badge shows. The waits of a thread's own session (sign-in, usage limit, a
// start held at a prompt) travel in `workers.status`, not in the thread's status; the frames here are parsed by the protocol.
describe('needs you waits', () => {
  afterEach(cleanup)
  beforeEach(() => localStorage.clear())

  const NOW = Date.parse('2026-10-28T16:00:00.000Z')
  const SINCE = '2026-10-28T15:30:00.000Z'

  const home = (client: FakeClient, w?: WorkersStatusT, localSnoozed: ReadonlyMap<string, number> = new Map()) =>
    buildHome({ ...client.store.getState(), workers: w }, { nowMs: NOW, timeZone: 'UTC', localSnoozed })
  const needsRows = (m: ReturnType<typeof buildHome>) => m.groups.find((g) => g.id === 'needs_you')?.rows ?? []

  describe('a card already covers the thread', () => {
    it('snoozing the card does not put its needs_you thread back under Needs you', () => {
      const card = makeCard({ thread_id: 'general' })
      const client = setup({ cards: [card] })
      client.store.setState((s) => ({
        ...s,
        statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: SINCE } },
      }))
      const m = home(client, undefined, new Map([[card.id, NOW + 60_000]]))
      expect(needsRows(m)).toEqual([])
      expect(m.needsYouCount).toBe(0)
    })
  })
})

// Home "Snooze" on a card ends in time to answer it: after an hour, or 5 minutes before the card expires if that is sooner.
describe('snooze before expiry', () => {
  const MIN = 60_000
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-28T16:00:00.000Z'))
  })
  afterEach(() => vi.useRealTimers())

  const NOW = Date.parse('2026-10-28T16:00:00.000Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More actions for Run the deploy' }))
  const listed = (id: string) => document.querySelector(`[data-group="needs_you"] [data-row-id="${id}"]`) !== null

  it('a device whose clock is behind still gets the snoozed card back before the relay expires it', () => {
    const card = makeCard({ title: 'Run the deploy', expires_at: iso(NOW + 50 * MIN) })
    const client = setup({ cards: [card] })
    client.store.setState((s) => ({ ...s, clockOffset: 20 * MIN }))
    renderWith(<HomeScreen />, client)
    openMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    fireEvent.click(screen.getByRole('button', { name: /^(In an hour|Shortly before it runs out)/ }))
    act(() => void vi.advanceTimersByTime(24 * MIN))
    expect(listed(card.id)).toBe(false)
    act(() => void vi.advanceTimersByTime(2 * MIN))
    expect(listed(card.id)).toBe(true)
  })
})
