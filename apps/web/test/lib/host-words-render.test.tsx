// The first-week screens, rendered for each computer the agent can run on: a Mac reads its sentences as before; a
// computer not known yet (every first pairing) reads no "Mac" (lib/hostWords.ts). An older bridge that still says
// 'windows' or 'linux' reads as a computer not known yet.
import { HOST_LINUX_FEATURE, HOST_MAC_FEATURE, HOST_WINDOWS_FEATURE, type Host } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OfflineBadge } from '../../src/features/agents/AgentsList.tsx'
import { EmptyState } from '../../src/features/schedules/Empty.tsx'
import { OfflineBanner } from '../../src/features/schedules/Health.tsx'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { hostFrom, PAIR_WAYS, rememberedHost, rememberHost } from '../../src/lib/hostWords.ts'
import { onReady } from '../../src/lib/socket-frames-catchup.ts'
import type { FrameContext } from '../../src/lib/socket-frames-context.ts'

const FEATURE: Record<Host, string> = {
  mac: HOST_MAC_FEATURE,
  windows: HOST_WINDOWS_FEATURE,
  linux: HOST_LINUX_FEATURE,
}
const HOSTS: Array<Host | null> = ['mac', null]
// the protocol's Host still has these two: an older bridge may send them
const OLD_BRIDGE_HOSTS: Host[] = ['windows', 'linux']
const MAC_WORD = /\bMac\b/

function on(
  host: Host | null,
  patch: (s: ReturnType<ReturnType<typeof createFakeClient>['store']['getState']>) => object = () => ({}),
) {
  const client = createFakeClient({ host: host === 'mac' ? 'mac' : 'none' })
  const s = client.store.getState()
  const rest = (s.presence.features ?? []).filter((f) => !Object.values(FEATURE).includes(f))
  client.store.setState({ presence: { ...s.presence, features: host ? [FEATURE[host], ...rest] : rest } })
  client.store.setState(patch(client.store.getState()))
  return (ui: ReactNode) =>
    render(
      <ClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </ClientProvider>,
    ).container.textContent ?? ''
}

beforeEach(() => localStorage.clear())
afterEach(() => cleanup())

describe('rendered for each host', () => {
  it("the schedules screens: a Mac's words as before; elsewhere no Mac", () => {
    for (const host of HOSTS) {
      const r = on(host)
      const empty = r(<EmptyState kind="not_installed" agent="Talos" snapshot={null} onTell={() => {}} />)
      cleanup()
      const offline = r(<EmptyState kind="mac_offline" agent="Talos" snapshot={null} onTell={() => {}} />)
      cleanup()
      const banner = r(<OfflineBanner asOf={null} />)
      cleanup()
      if (host === 'mac') {
        expect(empty).toContain('No scheduler on your Mac yet. Talos uses Chronos to run jobs on a schedule.')
        expect(offline).toContain('Your Mac is offline.Schedules show up here once your Mac is back.')
        expect(banner).toBe('Your Mac is offline. Changes and Run now need your Mac.')
        continue
      }
      for (const t of [empty, offline, banner]) expect(t, `${host}`).not.toMatch(MAC_WORD)
    }
  })

  it('the agents list badge', () => {
    for (const host of HOSTS) {
      const t = on(host)(<OfflineBadge offline="mac" />)
      cleanup()
      expect(t).toBe(host === 'mac' ? 'Mac offline' : 'Computer offline')
    }
  })

  it('the pairing wait banner names a way that exists on that computer, and never Mac elsewhere', () => {
    for (const host of HOSTS) {
      on(host, () => ({ connection: 'online', deviceId: 'd_test', devicePinned: false }))(<Banners />)
      // the instructions are behind More on the compact banner line
      fireEvent.click(screen.getByRole('button', { name: 'More' }))
      const t = document.body.textContent ?? ''
      cleanup()
      if (host === 'mac') {
        expect(t).toContain(
          "Waiting for your Mac to confirm this device.If your Mac isn't asking: on your Mac, open Mac Permissions & Startup, go to Phone & Mac and press Connect a phone… to start again, open the new link here, and confirm the four words on your Mac. Your Mac needs to be on.",
        )
        continue
      }
      // a first pairing (unknown host) names the Mac's way; nothing else says Mac
      expect(t.replace(PAIR_WAYS, ''), `${host}`).not.toMatch(MAC_WORD)
      expect(t).toContain(PAIR_WAYS)
    }
  })
})

describe('the remembered host', () => {
  it('keeps only a known host, and the live one wins', () => {
    expect(rememberedHost()).toBeNull()
    rememberHost(null)
    expect(rememberedHost()).toBeNull()
    rememberHost('linux') // not kept: only a Mac is known
    expect(rememberedHost()).toBeNull()
    rememberHost('mac')
    expect(rememberedHost()).toBe('mac')
    expect(hostFrom(undefined)).toBe('mac') // before sign-in and while offline
    expect(hostFrom([HOST_MAC_FEATURE])).toBe('mac')
    localStorage.setItem('talos.host', 'amiga')
    expect(rememberedHost()).toBeNull()
  })
})

describe('learning the host', () => {
  it('a ready frame teaches it, not only a presence change (the relay sends presence only when it changes)', () => {
    const frame = { ...readyFixture, presence: { ...readyFixture.presence, features: [HOST_MAC_FEATURE] } }
    // every context call is a no-op: only what onReady remembers is read here
    const ctx = new Proxy({}, { get: () => () => 0 }) as unknown as FrameContext
    try {
      onReady(ctx, frame as never)
    } catch {
      // the stub context can't hold the rest of the catch-up; the host is learned first
    }
    expect(rememberedHost()).toBe('mac')
  })
})

describe('the schedule form', () => {
  const BACKGROUND = /in the background \(no agent needed\)/i
  it('a Mac and a computer not known yet both keep every runner and permission', () => {
    for (const host of HOSTS) {
      const t = on(host)(<ScheduleForm mode="create" />)
      cleanup()
      expect(t, `${host}`).toMatch(BACKGROUND)
      expect(t).toContain('With my live agent')
      expect(t).toContain('Only the tools I list')
    }
  })
})

describe("an older bridge that still says 'windows' or 'linux'", () => {
  const screens = (host: Host | null) => {
    const r = on(host)
    const out: string[] = []
    for (const ui of [
      <EmptyState key="a" kind="not_installed" agent="Talos" snapshot={null} onTell={() => {}} />,
      <EmptyState key="b" kind="mac_offline" agent="Talos" snapshot={null} onTell={() => {}} />,
      <OfflineBanner key="c" asOf={null} />,
      <OfflineBadge key="d" offline="mac" />,
      <ScheduleForm key="e" mode="create" />,
    ]) {
      out.push(r(ui))
      cleanup()
    }
    on(host, () => ({ connection: 'online', deviceId: 'd_test', devicePinned: false }))(<Banners />)
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    out.push(document.body.textContent ?? '')
    cleanup()
    return out
  }

  it('every screen reads exactly as for a computer not known yet, and none of it says Mac', () => {
    const unknown = screens(null)
    for (const h of OLD_BRIDGE_HOSTS) {
      const seen = screens(h)
      expect(seen, h).toEqual(unknown)
      for (const t of seen) expect(t.replace(PAIR_WAYS, ''), h).not.toMatch(MAC_WORD)
    }
  })

  it('it is not taken for a Mac, even when this device remembers one, and it is not remembered', () => {
    rememberHost('mac')
    for (const h of OLD_BRIDGE_HOSTS) expect(hostFrom([FEATURE[h]]), h).toBeNull()
    localStorage.clear()
    for (const h of OLD_BRIDGE_HOSTS) {
      rememberHost('mac') // heard earlier: the older bridge heard now replaces it
      rememberHost(h)
      expect(rememberedHost(), h).toBeNull()
    }
    localStorage.setItem('talos.host', 'windows') // written by an earlier version of the app
    expect(rememberedHost()).toBeNull()
  })
})
