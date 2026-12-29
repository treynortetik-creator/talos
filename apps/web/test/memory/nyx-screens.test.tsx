import { NYX_AGENTS_FEATURE, NYX_READ_FEATURE, type ThreadT } from '@talos-app/protocol'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NyxScreen } from '../../src/features/memory/NyxScreen.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { createSocketNyxRead } from '../../src/lib/socketNyxRead.ts'
import type { NyxAgentRow, NyxReadClient, NyxReadResult } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

  function mount(first: NyxReadResult) {
    const next = { add: ok([]) }
    const nyx = { agents: async () => first, agentAdd: async () => next.add, agentRemove: vi.fn(async () => ok([])) }
    const c: FakeClient = setup()
    c.store.setState((s) => ({
      config: s.config ? { ...s.config, memory: { nyx_url: SAVED } } : s.config,
      threads: [...s.threads, thread('trip', 'Trip'), thread('shared', 'Shared one')],
      presence: {
        ...s.presence,
        features: [NYX_AGENTS_FEATURE],
      },
    }))
    Object.assign(c, { nyxRead: nyx as unknown as NyxReadClient })
    renderWith(<NyxScreen />, c, '/memory/nyx')
    return { c, nyx, next }
  }
  const box = (id: string) => screen.findByTestId(`nyx-agent-${id}`) as Promise<HTMLInputElement>
  const stateOf = (id: string) => document.getElementById(`nyx-agent-state-${id}`)?.textContent

  describe('the asks', () => {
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
  })
})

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

  function mount(url: string) {
    const c = setup()
    c.store.setState((s) => ({
      config: s.config ? { ...s.config, memory: { nyx_url: 'https://nyx.example.com/' } } : s.config,
      presence: {
        ...s.presence,
        features: [NYX_READ_FEATURE],
      },
    }))
    Object.assign(c, {
      nyxRead: { status: async () => ({ state: 'signed_out' }), signIn: async () => ({ state: 'signed_out', url }) },
    })
    renderWith(<NyxScreen />, c, '/memory/nyx')
    return c
  }

  describe('signing in', () => {
    it.each([
      ['another host', 'https://evil.example.com/authorize?x=1'],
      ['the right host with another path', 'https://nyx.example.com/sign-in?x=1'],
      [
        'a name before an at-sign that makes the real host another',
        'https://nyx.example.com\u0040evil.example.com/authorize',
      ],
      ['plain http', 'http://nyx.example.com/authorize?x=1'],
    ])('refuses a sign-in address on %s', async (_why, url) => {
      mount(url)
      await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Nyx' }))
      expect(opened).not.toHaveBeenCalled()
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(screen.queryByRole('link', { name: 'Open the page again' })).toBeNull()
    })
  })
})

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
  const mount = (c: FakeClient) => renderWith(<NyxScreen />, c, '/memory/nyx')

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

  it.each([
    ['a scope it does not know', { state: 'ok', items: [{ ...item, scope: 'world' }] }],
    ['a page with a body that is not text', { state: 'ok', page: { ...item, body: 5, source: null, version: 1 } }],
  ])('refuses an answer with %s', async (_why, body) => {
    const c = createSocketNyxRead({ ask: async (f) => ({ ...env, request_id: f.request_id, ...body }) })
    await expect(c.search('j')).rejects.toBeInstanceOf(TalosClientError)
  })
})
