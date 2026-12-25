import { composePermissionCard, type MessageT, WorkersStatus, type WorkersStatusT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { buildHome } from '../../src/features/home/groups.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { useNeedsYouCount } from '../../src/features/home/useHomeModel.ts'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { useNativePush } from '../../src/features/pwa/nativePush.ts'
import { isPushOff, usePushState } from '../../src/features/pwa/push.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { ThreadRowMenu } from '../../src/features/threads/ThreadRowMenu.tsx'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'
import { getPlatform, type PushPermission } from '../../src/lib/platform.ts'
import { AppErrorBoundary, CHUNK_RELOAD_FLAG, pageReload } from '../../src/ui/ErrorBoundary.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { restoreDeviceZone, setDeviceZone } from '../helpers/device-zone.ts'
import { replayClient } from '../search/replay.ts'

function Boom({ msg }: { msg: string }): never {
  throw new Error(msg)
}

function Where() {
  const l = useLocation()
  return <p data-testid="where">{l.pathname + l.search}</p>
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

/** The number the tab title and the app's icon are made from, drawn so a test can read it. */
function Badge() {
  const n = useNeedsYouCount()
  return n > 0 ? (
    <span role="img" aria-label={`${n} need you`}>
      {n}
    </span>
  ) : null
}

/** The number the tab title and the app's icon are made from, drawn so a test can read it. */
function BadgeNeedsYou() {
  const n = useNeedsYouCount()
  return n > 0 ? (
    <span role="img" aria-label={`${n} need you`}>
      {n}
    </span>
  ) : null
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

    it('a failed row shows neither the call nor the raw result', () => {
      const c = perm('ccccc', 'touch /tmp/r23-d.txt', { state: 'failed', result: { ok: false, text: 'spawn ENOENT' } })
      renderWith(<HomeScreen />, setup({ cards: [c] }))
      expect(document.body.textContent).toContain('Open it to see what happened.')
      expect(document.body.textContent).not.toMatch(/ENOENT|r23-d/)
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

    it('an older bridge placeholder is never shown as the call', () => {
      const c = perm('eeeee', 'x', {
        body: 'This call is too long to show here whole. Approve or deny it at the Mac.',
        state: 'resolved',
        result: { ok: true, text: 'Sent to Claude Code' },
      })
      renderWith(<HomeScreen />, setup({ cards: [c] }))
      expect(document.body.textContent).not.toContain('too long to show here whole')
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

  // ---- D28 ----
  describe('D28: Home snooze survives leaving the screen', () => {
    const card = () => makeCard({ title: 'Reply to venue' })

    it('a snoozed row is still snoozed after the screen is left and opened again', async () => {
      const client = setup({ cards: [card()] })
      const first = renderWith(<HomeScreen />, client)
      expect(screen.getByRole('tab', { name: 'Needs you (1)' })).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: /More actions for Reply to venue/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Snooze' }))
      await userEvent.click(screen.getByRole('button', { name: /^In an hour/ }))
      expect(screen.getByRole('tab', { name: 'Needs you (0)' })).toBeTruthy()
      first.unmount()
      renderWith(<HomeScreen />, client)
      expect(screen.getByRole('tab', { name: 'Needs you (0)' })).toBeTruthy()
      expect(screen.getByRole('tab', { name: 'Up next (1)' })).toBeTruthy()
    })
  })

  // ---- D29 ----
  describe('D29: Search is easy to reach', () => {
    function mountSearch(url: string) {
      const replay = replayClient()
      const client = Object.assign(createFakeClient(), { search: replay })
      render(
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[url]}>
            <Routes>
              <Route path="search" element={<SearchScreen />} />
            </Routes>
            <Where />
          </MemoryRouter>
        </ClientProvider>,
      )
      return replay
    }

    it('/search?q=release runs that search on arrival', async () => {
      const replay = mountSearch('/search?q=release')
      expect(((await screen.findByRole('searchbox', { name: 'Search messages' })) as HTMLInputElement).value).toBe(
        'release',
      )
      await waitFor(() => expect(replay.asked[0]?.q).toBe('release'), { timeout: t(3000) })
    })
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

    it('an http image is a tappable chip, never an img', () => {
      const d = dom('![a chart of sales](https://cdn.example.com/x.png)')
      expect(d.querySelector('img')).toBeNull()
      const a = d.querySelector('a.md-image-chip')
      expect(a?.getAttribute('href')).toBe('https://cdn.example.com/x.png')
      expect(a?.textContent).toBe('Image: a chart of sales')
      expect(a?.getAttribute('rel')).toBe('noopener noreferrer')
      expect(a?.getAttribute('target')).toBe('_blank')
    })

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

describe('home', () => {
  afterEach(() => vi.useRealTimers())

  const NOW = Date.parse('2026-10-28T16:00:00.000Z')
  const status = (thread_id: string, state: 'idle' | 'working' | 'needs_you' | 'queued') => ({
    thread_id,
    state,
    since: '2026-10-28T15:30:00.000Z',
  })

  function seeded() {
    const pendingSoon = makeCard({ title: 'Reply to venue', expires_at: '2026-10-28T20:00:00.000Z' })
    const pendingLater = makeCard({ title: 'Publish notes', kind: 'publish', expires_at: '2026-10-29T20:00:00.000Z' })
    const doneToday = makeCard({
      title: 'Sent invoice',
      state: 'done',
      resolution: { action: 'primary', at: '2026-10-28T09:00:00.000Z', edited: false, payload_hash: 'sha256:x' },
      result: { ok: true, text: 'Sent', at: '2026-10-28T09:00:00.000Z' },
    })
    const doneYesterday = makeCard({
      title: 'Old thing',
      state: 'done',
      resolution: { action: 'primary', at: '2026-10-27T09:00:00.000Z', edited: false, payload_hash: 'sha256:x' },
      result: { ok: true, text: 'Sent', at: '2026-10-27T09:00:00.000Z' },
    })
    const client = setup({ cards: [pendingLater, pendingSoon, doneToday, doneYesterday] })
    client.store.setState((s) => ({
      ...s,
      threads: [
        ...s.threads,
        {
          id: 'research',
          name: 'Research',
          kind: 'fixed' as const,
          order: 2,
          notify: 'all' as const,
          archived: false,
          created_at: '2026-10-01T00:00:00.000Z',
        },
      ],
      statuses: { research: status('research', 'working') },
    }))
    return { client, pendingSoon, pendingLater }
  }

  describe('buildHome', () => {
    it('orders groups Needs you → Ready for review → Working → Done today, with counts', () => {
      const { client } = seeded()
      client.store.setState((s) => ({ ...s, unread: { general: 3 } }))
      const s = client.store.getState()
      const m = buildHome(s, { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
      expect(m.groups.map((g) => [g.id, g.rows.length])).toEqual([
        ['needs_you', 2],
        ['ready', 0], // general has a pending card, so it is not "ready"
        ['working', 1],
        ['done_today', 1],
      ])
      expect(m.needsYouCount).toBe(2)
    })

    it('puts the card that expires first on top', () => {
      const { client, pendingSoon } = seeded()
      const m = buildHome(client.store.getState(), { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
      expect(m.groups[0]?.rows[0]?.id).toBe(pendingSoon.id)
    })
  })

  describe('HomeScreen', () => {
    // the fixtures' "today" is a UTC day, and the screen counts days on the device's own calendar
    restoreDeviceZone()
    beforeEach(() => setDeviceZone('UTC'))

    it('tapping a card row opens /card/:id', async () => {
      const { client, pendingSoon } = seeded()
      renderWith(<HomeScreen />, client)
      await userEvent.click(screen.getByText('Reply to venue'))
      expect(screen.getByTestId('location').textContent).toBe(`/card/${pendingSoon.id}`)
    })

    it('Mark done on a ready-for-review thread marks it read', async () => {
      const client = setup()
      client.store.setState((s) => ({ ...s, unread: { general: 2 } }))
      renderWith(<HomeScreen />, client)
      await userEvent.click(screen.getByRole('button', { name: /More actions for General/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Mark done' }))
      expect(client.store.getState().unread.general).toBe(0)
    })

    it('Mark done on a thread whose messages are not loaded marks read up to its known seq, never 0', async () => {
      const client = setup()
      client.store.setState((s) => ({ ...s, unread: { general: 2 }, messages: {}, lastSeq: 0, serverSeq: 7 }))
      const marks: number[] = []
      const real = client.markThreadRead.bind(client)
      client.markThreadRead = (id, upTo, o) => {
        marks.push(upTo)
        return real(id, upTo, o)
      }
      renderWith(<HomeScreen />, client)
      await userEvent.click(screen.getByRole('button', { name: /More actions for General/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Mark done' }))
      expect(marks).toEqual([7])
      expect(client.store.getState().unread.general).toBe(0)
    })

    it('"What did I miss?" appears only with a catch-up summary and sends the intent', async () => {
      const client = setup()
      renderWith(<HomeScreen />, client)
      expect(screen.queryByRole('button', { name: 'What did I miss?' })).toBeNull()
      act(() => {
        client.store.setState((s) => ({
          ...s,
          catchup: {
            since_seq: 1,
            threads: [{ thread_id: 'general', unread: 2, last_ts: null, needs_you: false }],
            open_cards: 0,
          },
        }))
      })
      await userEvent.click(screen.getByRole('button', { name: 'What did I miss?' }))
      await waitFor(() => expect(client.sent).toHaveLength(1))
      const frame = client.sent.at(-1) as Record<string, unknown>
      expect(frame.type).toBe('message')
      expect(frame.intent).toBe('what_did_i_miss')
      expect(screen.getByTestId('location').textContent).toBe('/t/general')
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
  const openHomeMenu = () => fireEvent.click(screen.getByRole('button', { name: /More actions for General/ }))

  describe('the mark each menu sends', () => {
    it('Home: Mark done covers what was there when the menu opened', () => {
      const client = seeded(1)
      const read = vi.spyOn(client, 'markThreadRead')
      renderWith(<HomeScreen />, client)
      openHomeMenu()
      arrives(client, 2)
      fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
      expect(read.mock.calls).toEqual([['general', 500, { unreadThen: 1 }]])
    })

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

// #1963: a short drop of the app's link or of the Mac's presence must not make a waiting thread leave Needs you (the owner's
// no-flashing rule: lib/linkShown.ts). Home, the nav badge and the desktop pet read the same graced link. A drop that lasts
// longer than the grace removes the wait everywhere, and it comes back when both are online.
describe('needs you link grace', () => {
  const GRACE = 10_000
  const status = () =>
    WorkersStatus.parse({
      supported: true,
      supervisor_online: true,
      threads: [
        { thread_id: 'general', state: 'live', needs_you: { kind: 'sign in', since: new Date().toISOString() } },
      ],
      governor: { state: 'ok' },
      at: new Date().toISOString(),
    })
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  beforeEach(() => {
    vi.useFakeTimers()
    resetLinkShownForTests()
    setLinkGraceForTests(GRACE)
    localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    setLinkGraceForTests(0)
    resetLinkShownForTests()
    useSession.setState({ status: 'anon' })
  })

  describe('Home and the badge', () => {
    const drop = (c: FakeClient, which: 'app' | 'mac', down: boolean) =>
      c.store.setState((s) =>
        which === 'app'
          ? { ...s, connection: down ? 'offline' : 'online' }
          : { ...s, presence: { ...s.presence, bridge_online: !down } },
      )
    const shown = () => ({
      row: document.querySelector('[data-row-id="general"] ')?.textContent?.includes('sign in') ?? false,
      badge: screen.queryByLabelText(/\d+ need you/)?.textContent ?? '0',
      tab: screen.getByRole('tab', { name: /^Needs you/ }).textContent,
    })

    async function mount() {
      const client = setup()
      client.store.setState((s) => ({ ...s, unread: {} }))
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <Badge />
            <HomeScreen />
          </MemoryRouter>
        </ClientProvider>,
      )
      await act(async () => client.emit('workers.status', { status: status() }))
      expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
      return client
    }

    it.each(['app', 'mac'] as const)('a short drop of the %s changes nothing', async (which) => {
      const client = await mount()
      await act(async () => drop(client, which, true))
      await advance(2_000)
      expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
      await act(async () => drop(client, which, false))
      await advance(5_000)
      expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
    })

    it.each(['app', 'mac'] as const)(
      'a long drop of the %s removes the wait, and it returns when both are online',
      async (which) => {
        const client = await mount()
        await act(async () => drop(client, which, true))
        await advance(GRACE + 1_000)
        expect(shown()).toEqual({ row: false, badge: '0', tab: 'Needs you (0)' })
        await act(async () => drop(client, which, false))
        await advance(4_000)
        expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
      },
    )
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

  const workers = (item: Record<string, unknown>, supervisorOnline = true): WorkersStatusT =>
    WorkersStatus.parse({
      supported: true,
      supervisor_online: supervisorOnline,
      threads: [{ thread_id: 'general', ...item }],
      governor: { state: 'ok' },
      at: '2026-10-28T15:59:00.000Z',
    })

  const home = (client: FakeClient, w?: WorkersStatusT, localSnoozed: ReadonlyMap<string, number> = new Map()) =>
    buildHome({ ...client.store.getState(), workers: w }, { nowMs: NOW, timeZone: 'UTC', localSnoozed })
  const needsRows = (m: ReturnType<typeof buildHome>) => m.groups.find((g) => g.id === 'needs_you')?.rows ?? []

  describe('waits that travel in workers.status', () => {
    it.each([
      ['sign-in needed', { state: 'live', needs_you: { kind: 'sign in', since: SINCE } }, /sign in/i],
      [
        'usage limit',
        { state: 'live', needs_you: { kind: 'usage limit', since: SINCE, resets_at: '2026-10-28T18:00:00.000Z' } },
        /usage limit/i,
      ],
      [
        'start held at a prompt',
        { state: 'starting', needs_you: { kind: 'trust this folder', since: SINCE } },
        /to trust a folder/,
      ],
    ])('%s: the thread is under Needs you, once, and counted', (_n, item, reason) => {
      const client = setup()
      const m = home(client, workers(item))
      const rows = needsRows(m)
      expect(rows.map((r) => r.id)).toEqual(['general'])
      expect(m.needsYouCount).toBe(1)
      const row = rows[0]
      expect(row?.kind === 'thread' ? row.reason : '').toMatch(reason)
    })

    it('a session that is not reporting (Mac offline) is not a live wait', () => {
      const client = setup()
      const m = home(client, workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } }, false))
      expect(needsRows(m)).toEqual([])
    })
  })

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

  describe('one count for Home and the nav badge', () => {
    it('match with a card, a waiting thread and a snoozed card', async () => {
      const shown = makeCard({ thread_id: 'inbox' })
      const snoozedCard = makeCard({ thread_id: 'inbox' })
      const client = setup({ cards: [shown, snoozedCard] })
      localStorage.setItem('talos.home.snoozed', JSON.stringify({ [snoozedCard.id]: Date.now() + 3_600_000 }))
      client.store.setState((s) => ({
        ...s,
        statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: new Date().toISOString() } },
      }))
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <BadgeNeedsYou />
            <HomeScreen />
          </MemoryRouter>
        </ClientProvider>,
      )
      const badge = screen.getByLabelText(/\d+ need you/)
      const tab = screen.getByRole('tab', { name: /^Needs you \(\d+\)/ })
      expect(badge.textContent).toBe('2')
      expect(tab.textContent).toBe('Needs you (2)')
      // and a snooze made on Home reaches the badge at once
      await userEvent.click(screen.getByRole('button', { name: /More actions for Reply to the venue/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Snooze' }))
      await userEvent.click(screen.getByRole('button', { name: /^In an hour/ }))
      expect(screen.getByRole('tab', { name: /^Needs you/ }).textContent).toBe('Needs you (1)')
      expect(screen.getByLabelText(/\d+ need you/).textContent).toBe('1')
    })
  })
})

// First day: the owner taps "Turn on notifications" on Home in a browser, and it does not work. The card stays and says so (#2238).
describe('setup card web failure', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    usePushState.setState({ permission: 'default', off: false, refreshFailed: false, busy: false, message: null })
  })

  const SUB = { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }
  const FAILED = "Couldn't turn notifications on."
  const REFUSED = 'Notifications are off for this app.'

  /** A browser that has not been asked yet and answers the prompt with `answer`. */
  function browser(answer: PushPermission) {
    const b = { permission: 'default' as PushPermission }
    const push = getPlatform().push
    vi.spyOn(push, 'permission').mockImplementation(() => b.permission)
    vi.spyOn(push, 'subscribe').mockImplementation(async () => {
      b.permission = answer
      return answer === 'granted' ? SUB : null
    })
    vi.spyOn(push, 'resubscribe').mockImplementation(async () => (b.permission === 'granted' ? SUB : null))
    vi.spyOn(push, 'unsubscribe').mockResolvedValue()
    return b
  }

  /** The relay: /api/me always answers, every other call gets whatever `answer` returns. */
  function relay(answer: () => Response | Promise<Response>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (u: string) =>
        String(u).includes('/api/me')
          ? new Response(JSON.stringify({ vapid_public_key: 'k' }), { status: 200 })
          : answer(),
      ),
    )
  }

  const settled = (message: string) =>
    waitFor(() => {
      expect(usePushState.getState().message).toBe(message)
      expect(usePushState.getState().busy).toBe(false)
    })

  it('Turn on allowed by the browser but refused by the server: Home says so and lets the owner try again', async () => {
    browser('granted')
    relay(() => new Response('{}', { status: 503 }))
    renderWith(<HomeScreen />, setup({}))
    fireEvent.click(await screen.findByTestId('setup-enable'))
    await settled(FAILED)
    expect(isPushOff()).toBe(true) // notifications are off on this device, and stay off on every later open
    expect(screen.queryByText(FAILED)).not.toBeNull()
    expect((screen.getByTestId('setup-enable') as HTMLButtonElement).disabled).toBe(false)
  })

  it('the retry keeps the card up while it runs, and the card goes once notifications are on', async () => {
    browser('granted')
    let answer: () => Response | Promise<Response> = () => new Response('{}', { status: 503 })
    relay(() => answer())
    renderWith(<HomeScreen />, setup({}))
    fireEvent.click(await screen.findByTestId('setup-enable'))
    await settled(FAILED)

    let release: (r: Response) => void = () => {}
    const held = new Promise<Response>((r) => {
      release = r
    })
    const post = vi.fn(() => held)
    answer = post
    fireEvent.click(screen.getByTestId('setup-enable'))
    await waitFor(() => expect(post).toHaveBeenCalled())
    expect((screen.getByTestId('setup-enable') as HTMLButtonElement).disabled).toBe(true)
    release(new Response('{}', { status: 200 }))
    await waitFor(() => expect(screen.queryByTestId('setup-card')).toBeNull())
    expect(isPushOff()).toBe(false)
  })

  it('Turn on refused in the browser prompt: Home says notifications are off and how to undo it, with no dead button', async () => {
    const b = browser('denied')
    relay(() => new Response('{}', { status: 200 }))
    renderWith(<HomeScreen />, setup({}))
    fireEvent.click(await screen.findByTestId('setup-enable'))
    await settled(REFUSED)
    expect(screen.queryByText(REFUSED)).not.toBeNull()
    expect(screen.getByTestId('setup-card').textContent).toContain('device settings')
    expect(screen.queryByTestId('setup-enable')).toBeNull() // the browser will not ask a second time
    expect(screen.queryByRole('button', { name: 'Open Settings' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Not now' })).not.toBeNull()

    // Unblocked in the browser: the button is back.
    b.permission = 'default'
    act(() => usePushState.getState().refresh())
    expect(screen.queryByTestId('setup-enable')).not.toBeNull()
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

  // 24 h: control. 60 min: RULE_CARD_EXPIRY_MS (apps/bridge/src/action-rule-asks.ts). 10 min: APP_CARD_EXPIRY_MS (packages/protocol/src/apps.ts).
  it.each([
    ['24 h (control)', 24 * 60],
    ['60 min (action rule card)', 60],
    ['10 min (app card)', 10],
  ])('a snoozed card that lives %s is back under Needs you before it expires', (_n, life) => {
    const t0 = Date.now()
    const card = makeCard({
      title: 'Run the deploy',
      created_at: new Date(t0).toISOString(),
      expires_at: new Date(t0 + life * MIN).toISOString(),
    })
    renderWith(<HomeScreen />, setup({ cards: [card] }))
    const listed = () => document.querySelector(`[data-group="needs_you"] [data-row-id="${card.id}"]`) !== null
    act(() => void vi.advanceTimersByTime(MIN)) // he sees it a minute later
    expect(listed()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Run the deploy' }))
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    fireEvent.click(screen.getByRole('button', { name: /^(In an hour|Shortly before it runs out)/ }))
    expect(listed()).toBe(false)
    let back = false
    while (Date.now() < t0 + Math.min(life, 90) * MIN && !back) {
      act(() => void vi.advanceTimersByTime(MIN))
      back = listed()
    }
    expect(back).toBe(true)
  })

  const NOW = Date.parse('2026-10-28T16:00:00.000Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More actions for Run the deploy' }))
  const snoozeButton = () => screen.queryByRole('button', { name: 'Snooze' })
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

  it('a snooze from a device whose clock is ahead never hides a card in its last 5 minutes', () => {
    const card = makeCard({ title: 'Run the deploy', expires_at: iso(NOW + 20 * MIN) })
    localStorage.setItem('talos.home.snoozed', JSON.stringify({ [card.id]: NOW + 21 * MIN }))
    renderWith(<HomeScreen />, setup({ cards: [card] }))
    act(() => void vi.advanceTimersByTime(14 * MIN))
    expect(listed(card.id)).toBe(false)
    act(() => void vi.advanceTimersByTime(2 * MIN))
    expect(listed(card.id)).toBe(true)
  })

  it('offers no Snooze on a card about to expire, and takes it away when time runs short with the menu open', () => {
    const card = makeCard({ title: 'Run the deploy', expires_at: iso(NOW + 8 * MIN) })
    renderWith(<HomeScreen />, setup({ cards: [card] }))
    openMenu()
    expect(snoozeButton()).not.toBeNull()
    act(() => void vi.advanceTimersByTime(3 * MIN))
    expect(snoozeButton()).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    // still listed: it needs an answer now
    expect(document.querySelector(`[data-group="needs_you"] [data-row-id="${card.id}"]`)).not.toBeNull()
  })
})
