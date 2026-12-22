// A window that reached the server but whose Mac has never connected must say so, with the one step, instead of an empty
// chat. A Mac that connected before and is away now is the existing offline banner's: it is not "not connected yet".
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isNeverConnected, NotConnectedYet } from '../../src/features/health/NotConnectedYet.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

const never = { bridge_online: false, last_seen: null, queue_depth: 0 }

describe('isNeverConnected', () => {
  it('the server is reached and the Mac was never heard: yes', () => {
    expect(isNeverConnected('online', never)).toBe(true)
  })
  it('the Mac was heard before and is away: no (the offline banner has it)', () => {
    expect(isNeverConnected('online', { ...never, last_seen: '2026-10-28T15:00:00.000Z' })).toBe(false)
  })
  it('the Mac is online: no', () => {
    expect(isNeverConnected('online', { ...never, bridge_online: true })).toBe(false)
  })
  it('the server is not reached (still connecting, offline): no, nothing is known yet', () => {
    for (const c of ['connecting', 'offline', 'unreachable'] as const) expect(isNeverConnected(c, never)).toBe(false)
  })
})

function show(host: string | null): void {
  localStorage.clear()
  if (host) localStorage.setItem('talos.host', host)
  const client = createFakeClient()
  client.store.setState((s) => ({ presence: { ...s.presence, features: [] } }))
  render(
    <ClientProvider client={client as never}>
      <NotConnectedYet />
    </ClientProvider>,
  )
}

describe('NotConnectedYet', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })
  it('a Mac: names the menu item, never a command or a technical word', async () => {
    show('mac')
    await waitFor(() => expect(document.body.textContent).toContain('Start your agent'))
    const t = document.body.textContent ?? ''
    expect(t).toContain('Not connected yet')
    expect(t).toContain('Start your agent')
    expect(t).not.toMatch(/Terminal|talos-app|relay|bridge|tmux|command/i)
  })
  it("a 'windows' host remembered from an older version reads as not known: no tray item", async () => {
    show('windows')
    await waitFor(() => expect(document.body.textContent).toContain('open Talos and start it'))
    const t = document.body.textContent ?? ''
    expect(t).toContain('Not connected yet')
    expect(t).not.toMatch(/tray|icon by the clock|PC/)
  })
  it('host not known: says your computer, with the one step', async () => {
    show(null)
    await waitFor(() => expect(document.body.textContent).toContain('open Talos and start it'))
    const t = document.body.textContent ?? ''
    expect(t).toContain('Not connected yet')
    expect(t).toMatch(/your computer/)
  })
})
