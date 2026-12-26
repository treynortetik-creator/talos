// R4: D53 text size, D48 the Mac's notification row.

import { AgentConfig } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { attachShell } from '../../src/features/native/attach.ts'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { ClientProvider, initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createShellBridge } from '../../src/lib/native/bridge.ts'
import { setMacNotifyPermission } from '../../src/lib/native/notifyPermission.ts'
import type { Shell } from '../../src/lib/native/shell.ts'
import { applyTheme, getTextSize, setTextSize } from '../../src/lib/theme.ts'

const detect = vi.hoisted(() => ({ kind: 'none' as 'none' | 'desktop', ios: false }))
vi.mock('../../src/lib/native.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native.ts')>()),
  isNativeShell: () => detect.ios,
}))
vi.mock('../../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/detect.ts')>()),
  detectShell: () => detect.kind,
}))

beforeEach(() => {
  detect.kind = 'none'
  detect.ios = false
  setMacNotifyPermission('unknown')
  localStorage.clear()
  document.documentElement.style.removeProperty('font-size')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Text size (D53)', () => {
  it('is kept per device and applied on launch by applyTheme (what main.tsx calls)', () => {
    setTextSize('larger')
    expect(localStorage.getItem('talos-text-size')).toBe('larger')
    document.documentElement.style.removeProperty('font-size')
    applyTheme()
    expect(document.documentElement.style.fontSize).toBe('130%')
    expect(getTextSize()).toBe('larger')
  })
})

function renderNotifications() {
  return render(
    <ClientProvider client={createFakeClient()}>
      <MemoryRouter>
        <NotificationsSection readOnly={false} />
      </MemoryRouter>
    </ClientProvider>,
  )
}

describe('Mac notifications row (D48)', () => {
  it('the shell message reaches the row through the real bridge, and an unknown value is refused', async () => {
    detect.kind = 'desktop'
    const config = AgentConfig.parse(readyFixture.agent_config)
    const bridge = createShellBridge({ post: () => {} })
    const store = createStore(() => ({ ...initialClientState(), config, threads: config.threads }))
    const client = { store, onFrame: () => () => {} } as unknown as TalosClient
    useSession.setState({ status: 'anon' })
    attachShell({ kind: 'desktop', bridge, platform: {} } as unknown as Shell, client)
    renderNotifications()
    expect(screen.getByTestId('mac-banner-status').getAttribute('data-permission')).toBe('unknown')
    act(() => void bridge.receive(JSON.stringify({ type: 'notify_permission', state: 'denied' })))
    await waitFor(() => expect(screen.getByTestId('mac-banner-status').getAttribute('data-permission')).toBe('denied'))
    let accepted: boolean | Promise<boolean> = true
    act(() => {
      accepted = bridge.receive(JSON.stringify({ type: 'notify_permission', state: 'maybe' }))
    })
    expect(accepted).toBe(false)
    expect(screen.getByTestId('mac-banner-status').getAttribute('data-permission')).toBe('denied') // unchanged
  })
})
