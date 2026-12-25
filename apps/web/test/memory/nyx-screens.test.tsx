import { type AgentConfigT, NYX_AGENTS_FEATURE, NYX_READ_FEATURE, type ThreadT } from '@talos-app/protocol'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryScreen } from '../../src/features/memory/index.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { createSocketNyxRead } from '../../src/lib/socketNyxRead.ts'
import type { NyxAgentRow, NyxReadClient, NyxReadResult } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

// Memory > Nyx > Add Nyx to agents: the rows a Mac reports (off, pending, on, failed, unavailable, and a thread that uses Main), the
// ask a box sends (the agent and the address on screen), the sign-in link that opens only on the saved Nyx, and a Mac that does not
// list nyx-agents/1 (every box off and disabled, nothing asked). Real components, a scripted NyxReadClient standing in for the Mac.
describe('nyx agents', () => {
  const SAVED = 'https://nyx.example.com/'
  const opened = vi.fn<(url: string) => boolean>()
  beforeEach(() => {
    setLinkGraceForTests(0)
    resetLinkShownForTests()
    opened.mockReset()
    opened.mockReturnValue(true)
    setPlatform({ ...webPlatform, openExternal: opened })
  })
  afterEach(() => {
    cleanup()
    setPlatform(webPlatform)
    setLinkGraceForTests(null)
    resetLinkShownForTests()
  })

  const thread = (id: string, name: string): ThreadT => ({
    id,
    name,
    kind: 'fixed',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
  })
  const ok = (agents: NyxAgentRow[], url?: string): NyxReadResult => ({ state: 'ok', agents, ...(url ? { url } : {}) })

  function mount(first: NyxReadResult | Error, listed = true) {
    const next = {
      agents: first as NyxReadResult | Error,
      add: ok([]) as NyxReadResult | Error,
      remove: ok([]) as NyxReadResult | Error,
    }
    const run = (k: keyof typeof next) =>
      vi.fn(async (..._a: unknown[]) => {
        const r = next[k]
        if (r instanceof Error) throw r
        return r
      })
    const nyx = { agents: run('agents'), agentAdd: run('add'), agentRemove: run('remove') }
    const c: FakeClient = setup()
    c.store.setState((s) => ({
      config: s.config ? { ...s.config, memory: { nyx_url: SAVED } } : s.config,
      threads: [...s.threads, thread('trip', 'Trip'), thread('shared', 'Shared one')],
      presence: {
        ...s.presence,
        features: [
          ...(s.presence.features ?? []).filter((f) => f !== NYX_AGENTS_FEATURE),
          ...(listed ? [NYX_AGENTS_FEATURE] : []),
        ],
      },
    }))
    Object.assign(c, {
      nyxRead: {
        status: vi.fn(),
        signIn: vi.fn(),
        search: vi.fn(),
        open: vi.fn(),
        signOut: vi.fn(),
        ...nyx,
      } as unknown as NyxReadClient,
    })
    renderWith(<MemoryScreen />, c, '/memory')
    return { c, nyx, next }
  }
  const box = (id: string) => screen.findByTestId(`nyx-agent-${id}`) as Promise<HTMLInputElement>
  const stateOf = (id: string) => document.getElementById(`nyx-agent-state-${id}`)?.textContent

  describe('the rows a Mac reports', () => {
    it('shows off, pending, on with its tools, failed with why, unavailable and uses Main, each with its own box', async () => {
      mount(
        ok([
          { id: 'main', state: 'on', tools: ['nyx_search', 'nyx_open'] },
          { id: 'trip', state: 'failed', why: 'The session could not connect to Nyx.' },
          { id: 'shared', state: 'uses_main' },
        ]),
      )
      expect((await box('main')).checked).toBe(true)
      await waitFor(() => expect(stateOf('main')).toBe('On: nyx_search, nyx_open'))
      expect(stateOf('trip')).toContain('could not connect to Nyx')
      expect((await box('trip')).checked).toBe(true)
      expect(stateOf('shared')).toBe('Uses Talos')
      expect((await box('shared')).disabled).toBe(true)
      expect((await box('shared')).checked).toBe(false)
    })
  })

  describe('why the list cannot be used now', () => {
    const OLD = 'This needs a newer Talos on your Mac.'
    const OFFLINE = 'Your Mac is offline. This comes back when it does.'
    const intro = () => screen.getByTestId('nyx-agents-intro').textContent
    const away = (c: FakeClient, online = false) =>
      act(() => c.store.setState((s) => ({ presence: { ...s.presence, bridge_online: online } })))

    it.each([
      ['did list', true],
      ['did not list', false],
    ])('an offline Mac that %s nyx-agents/1 is called offline, never too old', async (_why, listed) => {
      const { c } = mount(ok([]), listed)
      away(c)
      expect(intro()).toBe(OFFLINE)
      expect(screen.queryByText(OLD)).toBeNull()
      expect((await box('main')).disabled).toBe(true)
    })
  })

  describe('the asks', () => {
    it('a box that is turned on asks for that agent with the saved address, and takes the Mac’s rows', async () => {
      const m = mount(ok([]))
      m.next.add = ok([{ id: 'trip', state: 'pending', why: 'Takes effect when the agent restarts.' }])
      await userEvent.click(await box('trip'))
      expect(m.nyx.agentAdd).toHaveBeenCalledWith('trip', SAVED)
      await waitFor(() => expect(stateOf('trip')).toMatch(/^Waiting/))
      expect((await box('trip')).checked).toBe(true)
    })

    it('opens the Nyx sign-in the Mac asks for only when it is on the saved Nyx, and keeps it as a link', async () => {
      const m = mount(ok([]))
      m.next.add = ok([{ id: 'main', state: 'pending' }], 'https://nyx.example.com/authorize?client_id=c1&state=s1')
      await userEvent.click(await box('main'))
      const link = await screen.findByRole('link', { name: 'Sign in to Nyx to finish' })
      expect(link.getAttribute('href')).toBe('https://nyx.example.com/authorize?client_id=c1&state=s1')
      expect(opened).toHaveBeenCalledWith('https://nyx.example.com/authorize?client_id=c1&state=s1')
    })

    it('refuses a sign-in address on another host, and a thread box turned off asks to remove and says what stays for a while', async () => {
      const m = mount(ok([{ id: 'trip', state: 'on' }]))
      m.next.add = ok(
        [
          { id: 'main', state: 'pending' },
          { id: 'trip', state: 'on' },
        ],
        'https://evil.example.com/authorize?x=1',
      )
      await userEvent.click(await box('main'))
      await waitFor(() => expect(stateOf('main')).toBe('Waiting'))
      expect(screen.queryByRole('link', { name: 'Sign in to Nyx to finish' })).toBeNull()
      expect(opened).not.toHaveBeenCalled()
      await userEvent.click(await box('trip'))
      expect(m.nyx.agentRemove).toHaveBeenCalledWith('trip', SAVED)
      await screen.findByText(/keeps Nyx for up to 15 minutes/)
    })

    it('a failed ask says so and leaves the box as the Mac last said', async () => {
      const m = mount(ok([]))
      m.next.add = new TalosClientError('mac_offline', 'away')
      await userEvent.click(await box('main'))
      await screen.findByText("Your Mac is offline, so Nyx can't be connected now.")
      expect((await box('main')).checked).toBe(false)
    })
  })
})

// Memory > Nyx search: the app side of nyx.read. Real components on the fake client, with a scripted NyxReadClient standing in
// for the Mac. Covers the labels, a live open each time, "no longer available" on a 404, the timeout and disconnect states that keep
// the Open Nyx link, sign-in and expired grants, and a Mac that does not list nyx-read/1 (only the existing link).
describe('nyx read', () => {
  const opened = vi.fn<(url: string) => boolean>()
  beforeEach(() => {
    opened.mockReset()
    opened.mockReturnValue(true)
    setPlatform({ ...webPlatform, openExternal: opened })
  })
  afterEach(() => {
    cleanup()
    setPlatform(webPlatform)
  })

  const AUTH = 'https://nyx.example.com/authorize?client_id=c1&state=s1'
  const hit = (id: string, scope: 'mine' | 'team' | 'company', team_name: string | null, title: string) => ({
    id,
    title,
    scope,
    team_name,
    citation: `https://nyx.example.com/page/${id}`,
    snippet: `about ${title}`,
  })
  const RESULTS: NyxReadResult = {
    state: 'ok',
    items: [
      hit('p1', 'mine', null, 'Juniper notes'),
      hit('p2', 'team', 'Atlas', 'Juniper team'),
      hit('p3', 'company', null, 'Juniper policy'),
    ],
  }
  const PAGE: NyxReadResult = {
    state: 'ok',
    page: { ...hit('p2', 'team', 'Atlas', 'Juniper team'), body: 'Minutes of the call', source: null, version: 3 },
  }

  function nyx(over: Partial<Record<keyof NyxReadClient, NyxReadResult | Error>> = {}) {
    const script: Record<keyof NyxReadClient, NyxReadResult | Error> = {
      status: { state: 'signed_in' },
      signIn: { state: 'signed_out', url: AUTH },
      search: RESULTS,
      open: PAGE,
      signOut: { state: 'signed_out' },
      agents: { state: 'ok', agents: [] },
      agentAdd: { state: 'ok', agents: [] },
      agentRemove: { state: 'ok', agents: [] },
      ...over,
    }
    const fn = (k: keyof NyxReadClient) =>
      vi.fn(async (..._a: unknown[]) => {
        const r = script[k]
        if (r instanceof Error) throw r
        return r
      })
    const client = {
      status: fn('status'),
      signIn: fn('signIn'),
      search: fn('search'),
      open: fn('open'),
      signOut: fn('signOut'),
      agents: fn('agents'),
      agentAdd: fn('agentAdd'),
      agentRemove: fn('agentRemove'),
    }
    return { client: client as unknown as NyxReadClient, calls: client, script }
  }

  /** A client that has saved a Nyx address; `listed` says whether the Mac lists nyx-read/1. */
  function mount(n: ReturnType<typeof nyx>, listed = true): FakeClient {
    const c = setup()
    c.store.setState((s) => ({
      config: s.config ? { ...s.config, memory: { nyx_url: 'https://nyx.example.com/' } } : s.config,
      presence: {
        ...s.presence,
        features: [
          ...(s.presence.features ?? []).filter((f) => f !== NYX_READ_FEATURE),
          ...(listed ? [NYX_READ_FEATURE] : []),
        ],
      },
    }))
    Object.assign(c, { nyxRead: n.client })
    renderWith(<MemoryScreen />, c, '/memory')
    return c
  }
  const search = async (q = 'juniper') => {
    await userEvent.type(await screen.findByLabelText('Search Nyx'), q)
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))
  }

  describe('results', () => {
    it('labels each result Mine, the team name or Company', async () => {
      const n = nyx()
      mount(n)
      await search()
      const list = await screen.findByRole('list', { name: 'Nyx results' })
      const rows = within(list).getAllByRole('listitem')
      expect(
        rows.map((r) => [within(r).getByTestId('nyx-label').textContent, within(r).getByText(/^Juniper/).textContent]),
      ).toEqual([
        ['Mine', 'Juniper notes'],
        ['Atlas', 'Juniper team'],
        ['Company', 'Juniper policy'],
      ])
      expect(n.calls.search).toHaveBeenCalledWith('juniper')
    })
  })

  describe('open', () => {
    it('opens the page live every time, with no copy kept', async () => {
      const n = nyx()
      mount(n)
      await search()
      const open = async () => {
        await userEvent.click((await screen.findAllByRole('button', { name: /^Open Juniper team/ }))[0] as HTMLElement)
        await screen.findByText('Minutes of the call')
      }
      await open()
      expect(n.calls.open).toHaveBeenLastCalledWith('p2')
      await userEvent.click(screen.getByRole('button', { name: 'Back to results' }))
      await open()
      expect(n.calls.open).toHaveBeenCalledTimes(2)
    })

    it('a 404 says the page is no longer available to you', async () => {
      const n = nyx({ open: { state: 'gone' } })
      mount(n)
      await search()
      await userEvent.click((await screen.findAllByRole('button', { name: /^Open Juniper notes/ }))[0] as HTMLElement)
      expect(await screen.findByText('This page is no longer available to you.')).toBeTruthy()
      expect(screen.queryByText('Minutes of the call')).toBeNull()
    })
  })

  describe('when Nyx does not answer', () => {
    it.each([
      ['times out', { search: { state: 'timeout' } as NyxReadResult }],
      ['cannot be reached', { search: { state: 'unavailable' } as NyxReadResult }],
      ['loses the Mac', { search: new TalosClientError('mac_offline', 'offline') }],
    ])('a search that %s says so, offers a retry and keeps the Open Nyx link', async (_why, over) => {
      mount(nyx(over))
      await search()
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
      expect(screen.getByRole('link', { name: 'Open Nyx' }).getAttribute('href')).toBe('https://nyx.example.com/')
    })
  })

  describe('signing in', () => {
    it('offers Sign in to Nyx, opens the address the Mac made, and carries on once it is signed in', async () => {
      const n = nyx({ status: { state: 'signed_out' } })
      mount(n)
      await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Nyx' }))
      expect(opened).toHaveBeenCalledWith(AUTH)
      n.script.status = { state: 'signed_in' }
      await userEvent.click(await screen.findByRole('button', { name: 'I have signed in' }))
      expect(await screen.findByLabelText('Search Nyx')).toBeTruthy()
    })

    it.each([
      ['another host', 'https://evil.example.com/authorize?x=1'],
      ['the right host with another path', 'https://nyx.example.com/sign-in?x=1'],
      [
        'a name before an at-sign that makes the real host another',
        'https://nyx.example.com\u0040evil.example.com/authorize',
      ],
      ['plain http', 'http://nyx.example.com/authorize?x=1'],
    ])('refuses a sign-in address on %s', async (_why, url) => {
      mount(nyx({ status: { state: 'signed_out' }, signIn: { state: 'signed_out', url } }))
      await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Nyx' }))
      expect(opened).not.toHaveBeenCalled()
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(screen.queryByRole('link', { name: 'Open the page again' })).toBeNull()
    })

    it('an expired grant asks to sign in again, and keeps the link', async () => {
      const n = nyx({ search: { state: 'expired' } })
      mount(n)
      await search()
      expect(await screen.findByText('Your Nyx sign-in ended. Sign in again.')).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: 'Sign in to Nyx' }))
      expect(n.calls.signIn).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('link', { name: 'Open Nyx' })).toBeTruthy()
    })
  })
})

// The Nyx screen (/memory): the empty, connect and connected states, the https-only address check (no http, no javascript:, no
// spaces), the open-Nyx links, and the "Add Nyx to agents" list on a Mac that cannot do it yet (every box off, saying so). Real components on the fake
// client, which refuses what the Mac refuses.
describe('nyx', () => {
  const opened = vi.fn<(url: string) => boolean>()
  beforeEach(() => {
    opened.mockReset()
    opened.mockReturnValue(true)
    setPlatform({ ...webPlatform, openExternal: opened })
  })
  afterEach(() => {
    cleanup()
    setPlatform(webPlatform)
  })

  const patches = (c: FakeClient) =>
    c.sent.filter((f) => f.type === 'config.patch') as unknown as Array<{ patch: Record<string, unknown> }>
  const saved = (c: FakeClient) => (c.store.getState().config as AgentConfigT).memory?.nyx_url

  /** A client that has already connected Nyx, as the Mac would sync it. */
  function connected(url = 'https://nyx.example.com/'): FakeClient {
    const c = setup()
    c.store.setState((s) => (s.config ? { config: { ...s.config, memory: { nyx_url: url } } } : s))
    return c
  }
  const mount = (c: FakeClient) => renderWith(<MemoryScreen />, c, '/memory')

  describe('connecting', () => {
    it('saves the address as memory.nyx_url, opens Nyx sign-in once, and shows the connected state', async () => {
      const c = setup()
      mount(c)
      await userEvent.type(screen.getByLabelText('Nyx address'), '  https://nyx.example.com  ')
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
      expect(await screen.findByText('Connected to nyx.example.com')).toBeTruthy()
      expect(patches(c).at(-1)?.patch).toEqual({ memory: { nyx_url: 'https://nyx.example.com/' } })
      expect(saved(c)).toBe('https://nyx.example.com/')
      expect(opened).toHaveBeenCalledTimes(1)
      expect(opened).toHaveBeenCalledWith('https://nyx.example.com/sign-in')
      const note = screen.getByTestId('nyx-after')
      expect(note.textContent).toContain('Saved.')
      expect(note.textContent).not.toMatch(/opened/)
      expect(within(note).getByRole('link', { name: 'Sign in to Nyx' }).getAttribute('href')).toBe(
        'https://nyx.example.com/sign-in',
      )
    })

    it('when the Mac refuses, the owner is told, nothing opens, and it is still the empty state', async () => {
      const c = setup()
      c.failNextPatchWith('config_conflict')
      mount(c)
      await userEvent.type(screen.getByLabelText('Nyx address'), 'https://nyx.example.com')
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
      expect((await screen.findByRole('alert')).textContent).toMatch(/changed these settings at the same time/)
      expect(opened).not.toHaveBeenCalled()
      expect(saved(c)).toBeUndefined()
      expect(screen.queryByText(/Connected to/)).toBeNull()
      expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy()
    })
  })

  describe('the address check (https only, in the web)', () => {
    it.each([
      ['http', 'http://nyx.example.com'],
      ['javascript:', 'javascript:alert(1)'],
      ['sign-in details', `https://user:pw${'@'}nyx.example.com`],
    ])('refuses %s: a message, no save, no new tab', async (_why, value) => {
      const c = setup()
      mount(c)
      const field = screen.getByLabelText('Nyx address')
      if (value) await userEvent.type(field, value)
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toContain('https')
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(patches(c)).toHaveLength(0)
      expect(opened).not.toHaveBeenCalled()
    })
  })

  describe('connected state', () => {
    it('a stored address that is not https reads as not connected (no link is ever made from it)', () => {
      mount(connected('http://nyx.example.com'))
      expect(screen.queryByText(/Connected to/)).toBeNull()
      expect(screen.queryByRole('link', { name: 'Open Nyx' })).toBeNull()
      expect(screen.getByLabelText('Nyx address')).toBeTruthy()
    })

    it('a refused change keeps the old address', async () => {
      const c = connected()
      mount(c)
      await userEvent.click(screen.getByRole('button', { name: 'Change address' }))
      const field = screen.getByLabelText('Nyx address')
      await userEvent.clear(field)
      await userEvent.type(field, 'http://memory.example.org')
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
      await screen.findByRole('alert')
      expect(saved(c)).toBe('https://nyx.example.com/')
      expect(patches(c)).toHaveLength(0)
    })
  })
})

// The app's side of nyx.read: the socket client sends the shapes the Mac reads, and the answer (which came through the relay)
// is parsed against the frame's own schema before any screen sees it.
describe('socket nyx read', () => {
  const env = { v: 1, id: '01HZX0000000000000000000A0', ts: '2026-12-09T10:00:00.000Z', type: 'nyx.read_result' }
  const item = {
    id: 'p1',
    title: 'Juniper',
    scope: 'team',
    team_name: 'Atlas',
    citation: 'https://nyx.example.com/page/p1',
    snippet: 's',
  }

  function client(answer: (f: Record<string, unknown>) => Record<string, unknown>) {
    const sent: Array<Record<string, unknown>> = []
    const c = createSocketNyxRead({
      ask: async (f) => {
        sent.push(f)
        return { ...env, request_id: f.request_id, ...answer(f) }
      },
    })
    return { c, sent }
  }

  describe('socket nyx read', () => {
    it('sends one request per call, with its own fields only', async () => {
      const { c, sent } = client(() => ({ state: 'signed_in' }))
      await c.status()
      await c.signIn()
      await c.search('juniper')
      await c.open('p1')
      await c.signOut()
      expect(sent.map(({ type, op, q, page_id }) => [type, op, q, page_id])).toEqual([
        ['nyx.read', 'status', undefined, undefined],
        ['nyx.read', 'signin', undefined, undefined],
        ['nyx.read', 'search', 'juniper', undefined],
        ['nyx.read', 'open', undefined, 'p1'],
        ['nyx.read', 'signout', undefined, undefined],
      ])
      expect(new Set(sent.map((f) => f.request_id)).size).toBe(5)
    })

    it('returns the state, items and page of a good answer', async () => {
      const { c } = client(() => ({ state: 'ok', items: [item] }))
      expect(await c.search('j')).toEqual({ state: 'ok', items: [item] })
    })

    it.each([
      ['a scope it does not know', { state: 'ok', items: [{ ...item, scope: 'world' }] }],
      ['a page with a body that is not text', { state: 'ok', page: { ...item, body: 5, source: null, version: 1 } }],
    ])('refuses an answer with %s', async (_why, body) => {
      const { c } = client(() => body)
      await expect(c.search('j')).rejects.toBeInstanceOf(TalosClientError)
    })

    it('sends the agent ops with the agent and the address, and returns the rows (an unknown row state stays a string)', async () => {
      const rows = [
        { id: 'main', state: 'on', tools: ['nyx_search'] },
        { id: 'trip', state: 'a_newer_state' },
      ]
      const { c, sent } = client(() => ({ state: 'ok', agents: rows }))
      expect((await c.agents()).agents).toEqual(rows)
      await c.agentAdd('main', 'https://nyx.example.com/')
      await c.agentRemove('trip', 'https://nyx.example.com/')
      expect(sent.map(({ op, agent, nyx_url }) => [op, agent, nyx_url])).toEqual([
        ['agents', undefined, undefined],
        ['agent_add', 'main', 'https://nyx.example.com/'],
        ['agent_remove', 'trip', 'https://nyx.example.com/'],
      ])
    })

    it('refuses rows the relay made up in the wrong shape', async () => {
      const { c } = client(() => ({ state: 'ok', agents: [{ id: 'main' }] }))
      await expect(c.agents()).rejects.toBeInstanceOf(TalosClientError)
    })
  })
})
