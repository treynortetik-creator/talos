// Memory > Nyx search: the app side of nyx.read. Real components on the fake client, with a scripted NyxReadClient standing in
// for the Mac. Covers the labels, a live open each time, "no longer available" on a 404, the timeout and disconnect states that keep
// the Open Nyx link, sign-in and expired grants, and a Mac that does not list nyx-read/1 (only the existing link).

import { NYX_READ_FEATURE } from '@talos-app/protocol'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryScreen } from '../../src/features/memory/index.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import type { NyxReadClient, NyxReadResult } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

  it('shows "no results" for an empty answer rather than nothing', async () => {
    mount(nyx({ search: { state: 'ok', items: [] } }))
    await search('nothing')
    expect(await screen.findByText('Nothing in Nyx matches that.')).toBeTruthy()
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

  it('a status that times out still shows the link and a retry, not a signed-out screen', async () => {
    mount(nyx({ status: { state: 'timeout' } }))
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sign in to Nyx' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open Nyx' })).toBeTruthy()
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

  it('"I have signed in" before it is done says it is not signed in yet', async () => {
    mount(nyx({ status: { state: 'signed_out' } }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Nyx' }))
    await userEvent.click(await screen.findByRole('button', { name: 'I have signed in' }))
    expect(await screen.findByText('Not signed in yet.')).toBeTruthy()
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
    expect(screen.queryByRole('link', { name: 'Open the Nyx sign-in page' })).toBeNull()
  })

  it('while waiting, shows the checked sign-in address as a link to tap, since a new tab can be blocked', async () => {
    opened.mockReturnValue(false)
    const blocked = vi.spyOn(window, 'open').mockReturnValue(null)
    mount(nyx({ status: { state: 'signed_out' } }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in to Nyx' }))
    const link = await screen.findByRole('link', { name: 'Open the Nyx sign-in page' })
    expect(link.getAttribute('href')).toBe(AUTH)
    blocked.mockRestore()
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

  it('sign out returns to the sign-in button', async () => {
    const n = nyx()
    mount(n)
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out of Nyx' }))
    expect(n.calls.signOut).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('button', { name: 'Sign in to Nyx' })).toBeTruthy()
  })
})

describe('a Mac without nyx-read/1', () => {
  it('shows only the existing link and asks nothing', async () => {
    const n = nyx()
    mount(n, false)
    expect(await screen.findByRole('link', { name: 'Open Nyx' })).toBeTruthy()
    expect(screen.queryByLabelText('Search Nyx')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign in to Nyx' })).toBeNull()
    await waitFor(() => expect(n.calls.status).not.toHaveBeenCalled())
  })
})
