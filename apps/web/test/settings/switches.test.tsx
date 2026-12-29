import {
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type AlwaysAllowEntryT,
  type AlwaysToolEntryT,
  SETTINGS_LOCK_FEATURE,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { ToolApprovals } from '../../src/features/health/HealthScreen.tsx'
import { ALWAYS_ALLOWED_EMPTY, AlwaysAllowedSection } from '../../src/features/settings/AlwaysAllowedSection.tsx'
import { DeveloperSection } from '../../src/features/settings/DeveloperSection.tsx'
import { SETTINGS_LOCK_LABEL, SettingsLockSwitch } from '../../src/features/settings/SettingsLockSwitch.tsx'
import { ApprovalsSection } from '../../src/features/settings/sections.tsx'
import { TrustModeSwitch } from '../../src/features/settings/TrustModeSwitch.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

const Approvals = () => (
  <>
    <ApprovalsSection />
    <ToolApprovals />
  </>
)

describe('developer', () => {
  afterEach(() => cleanup())

  function mount(dev: Record<string, unknown>) {
    const client = createFakeClient()
    client.store.setState((s) => ({ config: { ...s.config, dev } as never }))
    const patch = vi.spyOn(client, 'patchConfig')
    render(
      <ClientProvider client={client}>
        <DeveloperSection readOnly={false} />
      </ClientProvider>,
    )
    return { patch }
  }

  const rowSwitch = (key: string) => within(screen.getByTestId(`dev-row-${key}`)).getByRole('switch')
  const master = () => within(screen.getByTestId('dev-mode')).getByRole('switch')
  const checked = (el: HTMLElement) => el.getAttribute('aria-checked')

  describe('Developer page', () => {
    it('keeps the fence on when a malformed config says "false"', () => {
      mount({ thread_fence: 'false', note_lookup: true })
      expect(checked(rowSwitch('thread_fence'))).toBe('true')
    })

    it('Developer mode on sends exactly the fence open, off exactly the fence back, and never note_lookup', async () => {
      const a = mount({ thread_fence: true, note_lookup: false })
      await act(async () => userEvent.click(master()))
      expect(a.patch).toHaveBeenLastCalledWith({ dev: { thread_fence: false } })
      await waitFor(() => expect(checked(master())).toBe('true')) // the save has landed (WebCrypto signing, past act())
      expect(checked(rowSwitch('note_lookup'))).toBe('false')
      await act(async () => userEvent.click(master()))
      expect(a.patch).toHaveBeenLastCalledWith({ dev: { thread_fence: true } })
      await waitFor(() => expect(checked(master())).toBe('false'))
      expect(checked(rowSwitch('note_lookup'))).toBe('false')
    })
  })
})

describe('extra lock', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    useSession.setState({ status: 'authed', me: null, offline: false })
  })

  function mount() {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })),
    )
    useSession.setState({ status: 'authed', me: null, offline: false })
    const client = createFakeClient()
    const s = client.store.getState()
    client.store.setState({ presence: { ...s.presence, bridge_online: true } } as never)
    const patch = vi.spyOn(client, 'patchConfig')
    render(
      <ClientProvider client={client}>
        <StorageProvider storage={createMemoryStorage()}>
          <MemoryRouter>
            <ApprovalsSection />
          </MemoryRouter>
        </StorageProvider>
      </ClientProvider>,
    )
    return { patch }
  }

  const row = () => screen.getByTestId('dev-row-os_sandbox')
  const sw = () => within(row()).getByRole('switch') as HTMLButtonElement

  describe('Account page: the experimental extra lock', () => {
    it('one tap sends exactly os_sandbox true, and back sends false', async () => {
      const { patch } = mount()
      await act(async () => userEvent.click(sw()))
      expect(patch).toHaveBeenLastCalledWith({ os_sandbox: true })
      await waitFor(() => expect(sw().getAttribute('aria-checked')).toBe('true'))
      await act(async () => userEvent.click(sw()))
      expect(patch).toHaveBeenLastCalledWith({ os_sandbox: false })
    })
  })
})

describe('settings lock', () => {
  afterEach(() => cleanup())

  function mount(locked = false) {
    const client = createFakeClient()
    client.store.setState((s) => ({
      presence: {
        ...s.presence,
        bridge_online: true,
        features: [...(s.presence.features ?? []), SETTINGS_LOCK_FEATURE],
      },
      config: s.config && { ...s.config, settings_lock: locked },
    }))
    const patch = vi.spyOn(client, 'patchConfig').mockResolvedValue(undefined)
    render(
      <ClientProvider client={client}>
        <SettingsLockSwitch />
      </ClientProvider>,
    )
    return { patch }
  }

  describe('Lock Talos settings', () => {
    it('writes the requested lock state', async () => {
      const { patch } = mount()
      const sw = screen.getByRole('switch', { name: SETTINGS_LOCK_LABEL })
      expect(sw.getAttribute('aria-checked')).toBe('false')
      await act(async () => userEvent.click(sw))
      expect(patch).toHaveBeenLastCalledWith({ settings_lock: true })
      cleanup()
      const again = mount(true)
      const on = screen.getByRole('switch', { name: SETTINGS_LOCK_LABEL })
      expect(on.getAttribute('aria-checked')).toBe('true')
      await act(async () => userEvent.click(on))
      expect(again.patch).toHaveBeenLastCalledWith({ settings_lock: false })
    })
  })
})

describe('trust controls', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  function stubStatus() {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => statusOf(), text: async () => '' }),
    )
  }
  const withConfig = (client: ReturnType<typeof setup>, over: Record<string, unknown>) =>
    client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, ...over } } : s))

  describe('Approvals: the permission relay switch', () => {
    it('saves the permission relay choice', async () => {
      stubStatus()
      const client = setup()
      withConfig(client, { permission_relay: false })
      renderWith(<Approvals />, client, '/settings/privacy-sharing')
      const row = screen.getByTestId('permission-relay-state')
      const sw = within(row).getByRole('switch')
      expect(sw.getAttribute('aria-checked')).toBe('false')
      fireEvent.click(sw)
      await waitFor(() => expect(client.store.getState().config?.permission_relay).toBe(true))
      expect(client.sent.at(-1)).toMatchObject({ type: 'config.patch', patch: { permission_relay: true } })
      expect((await screen.findByRole('status')).textContent).toMatch(/Restart the agent/)
      expect(
        within(screen.getByTestId('permission-relay-state')).getByRole('switch').getAttribute('aria-checked'),
      ).toBe('true')
    })
  })
})

describe('trust toggle', () => {
  afterEach(cleanup)
  const withConfig = (client: ReturnType<typeof setup>, over: Record<string, unknown>) =>
    client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, ...over } } : s))
  const sw = () => screen.getByRole('switch', { name: /Fewer questions/ })

  describe('Settings: trust mode switch', () => {
    it('enabling trust mode signs the change', async () => {
      const client = setup()
      renderWith(<TrustModeSwitch />, client, '/settings/account')
      fireEvent.click(sw())
      await waitFor(() => expect(client.store.getState().config?.trust_mode).toBe(true))
      const frame = client.sent.at(-1) as Record<string, unknown>
      expect(frame).toMatchObject({ type: 'config.patch', patch: { trust_mode: true } })
      expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
      expect(sw().getAttribute('aria-checked')).toBe('true')
    })

    it('a refusal from the Mac while turning it off keeps it On and shows the reason', async () => {
      const client = setup()
      withConfig(client, { trust_mode: true })
      client.patchConfig = async () => {
        throw new TalosClientError('config_conflict')
      }
      renderWith(<TrustModeSwitch />, client, '/settings/account')
      fireEvent.click(sw())
      expect((await screen.findByRole('alert')).textContent).toMatch(/at the same time/)
      expect(sw().getAttribute('aria-checked')).toBe('true')
    })
  })
})

describe('always allowed', () => {
  afterEach(() => cleanup())

  const ADDED = '2026-03-04T12:00:00.000Z'

  function mount({ list = [], tools = [] }: { list?: AlwaysAllowEntryT[]; tools?: AlwaysToolEntryT[] }) {
    const client = createFakeClient()
    client.store.setState((s) => ({
      presence: { ...s.presence, bridge_online: true, features: [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_TOOLS_FEATURE] },
      config: s.config && { ...s.config, always_allow: list, always_allow_tools: tools },
    }))
    render(
      <ClientProvider client={client}>
        <AlwaysAllowedSection />
      </ClientProvider>,
    )
    return client
  }
  const patches = (c: ReturnType<typeof createFakeClient>) => c.sent.filter((f) => f.type === 'config.patch')
  const TWO: AlwaysAllowEntryT[] = [
    { kind: 'email', destination: null, added_at: ADDED },
    { kind: 'publish', destination: null },
  ]

  describe('Settings: Always allowed', () => {
    it('Remove sends the whole list minus that kind, as one signed config.patch', async () => {
      const client = mount({ list: TWO })
      await userEvent.click(screen.getByRole('button', { name: 'Remove emails' }))
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      const frame = patches(client)[0] as Record<string, unknown>
      expect(frame.patch).toEqual({ always_allow: [{ kind: 'publish', destination: null }] })
      expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
      expect(client.store.getState().config?.always_allow).toEqual([{ kind: 'publish', destination: null }])
    })
  })

  const RULE_A: AlwaysToolEntryT = { tool: 'Bash', content: 'git status', scope: 'main', added_at: ADDED }

  describe('Settings: Always allowed, tool rules', () => {
    it('the same rule in another scope is its own row: Remove takes only the one tapped', async () => {
      const other: AlwaysToolEntryT = { ...RULE_A, scope: 'research' }
      const client = mount({ tools: [RULE_A, other] })
      await userEvent.click(screen.getAllByRole('button', { name: /^Remove: Run `git status`/ })[1] as HTMLElement)
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow_tools: [RULE_A] })
    })

    it('Remove all covers the tool rules too, in the same patch', async () => {
      const client = mount({ list: TWO, tools: [RULE_A] })
      await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({
        always_allow: [],
        always_allow_tools: [],
      })
      await waitFor(() => expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_EMPTY))
    })
  })
})
