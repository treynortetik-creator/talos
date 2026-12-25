import {
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type AlwaysAllowEntryT,
  type AlwaysToolEntryT,
  OS_SANDBOX_CONNECTORS,
  OS_SANDBOX_LIMITS,
  OS_SANDBOX_MCP_LEAD,
  OS_SANDBOX_MCP_LIMITS,
  OS_SANDBOX_TITLE,
  SETTINGS_LOCK_FEATURE,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { HealthScreen, ToolApprovals } from '../../src/features/health/HealthScreen.tsx'
import { WorkWording } from '../../src/features/integrations/WorkWording.tsx'
import {
  ALWAYS_ALLOWED_EMPTY,
  ALWAYS_ALLOWED_TITLE,
  ALWAYS_ALLOWED_TOOLS_HELP,
  AlwaysAllowedSection,
} from '../../src/features/settings/AlwaysAllowedSection.tsx'
import { DeveloperSection } from '../../src/features/settings/DeveloperSection.tsx'
import { NOT_CONNECTED_LINE } from '../../src/features/settings/offline.ts'
import { SETTINGS_LOCK_LABEL, SettingsLockSwitch } from '../../src/features/settings/SettingsLockSwitch.tsx'
import { ApprovalsSection } from '../../src/features/settings/sections.tsx'
import { TrustModeSwitch } from '../../src/features/settings/TrustModeSwitch.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

// The Approvals panel of Privacy & sharing: trust mode, the settings lock, the extra lock, always-allowed and the tool-prompts switch.
const Approvals = () => (
  <>
    <ApprovalsSection />
    <ToolApprovals />
  </>
)

describe('developer', () => {
  afterEach(() => cleanup())

  type Dev = Record<string, unknown> | 'missing'

  function mount(opts: { dev?: Dev; macOnline?: boolean; link?: boolean; hold?: boolean } = {}) {
    const client = createFakeClient()
    const s = client.store.getState()
    const base = s.config as unknown as Record<string, unknown>
    const { dev: _drop, ...noDev } = base
    const dev = opts.dev ?? { thread_fence: true, note_lookup: true }
    client.store.setState({
      presence: { ...s.presence, bridge_online: opts.macOnline ?? true },
      ...(opts.link === false ? { connection: 'reconnecting' as const } : {}),
      config: dev === 'missing' ? noDev : { ...noDev, dev },
    } as never)
    // `hold` keeps the call open until released, so a second tap can land while the first is saving
    const real = client.patchConfig.bind(client)
    let release: () => void = () => {}
    const patch = vi.spyOn(client, 'patchConfig').mockImplementation(async (p) => {
      if (opts.hold) await new Promise<void>((r) => (release = r))
      return real(p)
    })
    render(
      <ClientProvider client={client}>
        <DeveloperSection readOnly={false} />
      </ClientProvider>,
    )
    return { patch, client, release: () => release() }
  }

  const rowSwitch = (key: string) => within(screen.getByTestId(`dev-row-${key}`)).getByRole('switch')
  const master = () => within(screen.getByTestId('dev-mode')).getByRole('switch')
  const checked = (el: HTMLElement) => el.getAttribute('aria-checked')

  describe('Developer page', () => {
    it('reads a false value as off and a missing one as on', () => {
      mount({ dev: { thread_fence: false } })
      expect(checked(rowSwitch('thread_fence'))).toBe('false')
      expect(checked(rowSwitch('note_lookup'))).toBe('true')
      cleanup()
      mount({ dev: 'missing' })
      expect(checked(rowSwitch('thread_fence'))).toBe('true')
    })

    it.each([0, 'false', null, {}])('a garbled thread_fence (%j) reads as on', (v) => {
      mount({ dev: { thread_fence: v, note_lookup: true } })
      expect(checked(rowSwitch('thread_fence'))).toBe('true')
    })

    it('a tap sends only that row, and the switch follows the saved config', async () => {
      const { patch } = mount()
      await act(async () => userEvent.click(rowSwitch('thread_fence')))
      expect(patch).toHaveBeenCalledTimes(1)
      expect(patch).toHaveBeenLastCalledWith({ dev: { thread_fence: false } })
      // the save signs with WebCrypto, which act() does not wait for: on a loaded machine it lands after the click returns
      await waitFor(() => expect(checked(rowSwitch('thread_fence'))).toBe('false'))
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('Developer mode reads only the rows it moves: the notes choice never changes it', () => {
      mount()
      expect(checked(master())).toBe('false')
      cleanup()
      mount({ dev: { thread_fence: false, note_lookup: false } })
      expect(checked(master())).toBe('true')
      cleanup()
      mount({ dev: { thread_fence: false, note_lookup: true } })
      expect(checked(master())).toBe('true')
    })

    it('Developer mode on sends exactly the fence open, off exactly the fence back, and never note_lookup', async () => {
      const a = mount({ dev: { thread_fence: true, note_lookup: false } })
      await act(async () => userEvent.click(master()))
      expect(a.patch).toHaveBeenCalledTimes(1)
      expect(a.patch).toHaveBeenLastCalledWith({ dev: { thread_fence: false } })
      await waitFor(() => expect(checked(master())).toBe('true')) // the save has landed (WebCrypto signing, past act())
      expect(checked(rowSwitch('note_lookup'))).toBe('false')
      await act(async () => userEvent.click(master()))
      expect(a.patch).toHaveBeenCalledTimes(2)
      expect(a.patch).toHaveBeenLastCalledWith({ dev: { thread_fence: true } })
      await waitFor(() => expect(checked(master())).toBe('false'))
      expect(checked(rowSwitch('note_lookup'))).toBe('false')
    })

    it('a refused change leaves the switch where it was and shows the error', async () => {
      const { client } = mount()
      client.failNextPatchWith('config_conflict')
      await act(async () => userEvent.click(rowSwitch('thread_fence')))
      expect((await screen.findByRole('alert')).textContent).toMatch(/at the same time/)
      expect(checked(rowSwitch('thread_fence'))).toBe('true')
    })
  })
})

// Settings > Account: "Extra lock on protected files (experimental)" sits with Trust mode and the settings lock. Off by default,
// the limit lines under it, and one tap writes os_sandbox as an ordinary owner-signed config patch. Neutral fixtures only.
describe('extra lock', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    useSession.setState({ status: 'authed', me: null, offline: false })
  })

  function mount(opts: { macOnline?: boolean; fail?: string } = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })),
    )
    useSession.setState({ status: 'authed', me: null, offline: false })
    const client = createFakeClient()
    const s = client.store.getState()
    client.store.setState({ presence: { ...s.presence, bridge_online: opts.macOnline ?? true } } as never)
    const patch = vi.spyOn(client, 'patchConfig')
    if (opts.fail) client.failNextPatchWith(opts.fail as never)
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
    it('is there, says experimental, is off by default, and lists what it does not stop', () => {
      mount()
      expect(row().querySelector('label')?.textContent).toBe(OS_SANDBOX_TITLE)
      expect(OS_SANDBOX_TITLE.toLowerCase()).toContain('experimental')
      expect(sw().getAttribute('aria-checked')).toBe('false')
      expect(row().textContent).toContain("Experimental. It doesn't stop everything:")
      for (const l of OS_SANDBOX_LIMITS) expect(row().textContent).toContain(l)
      expect(row().textContent).toContain(OS_SANDBOX_CONNECTORS)
      expect(row().textContent).toContain(
        "With the extra lock on, your agent's commands can't use passwords saved in your Mac's keychain or your SSH keys (for example git or gh signed in through the keychain, or git over SSH). Token files still work.",
      )
      expect(row().textContent).toContain(OS_SANDBOX_MCP_LEAD)
      for (const l of OS_SANDBOX_MCP_LIMITS) expect(row().textContent).toContain(l)
    })

    it('Mac offline: greyed, and says so', () => {
      mount({ macOnline: false })
      expect(sw().disabled).toBe(true)
      expect(row().textContent).toMatch(/has to be online/)
    })

    it('a refused change says why, and the switch stays off', async () => {
      mount({ fail: 'config_conflict' })
      await act(async () => userEvent.click(sw()))
      expect((await within(row()).findByRole('alert')).textContent).toMatch(/at the same time/)
      expect(sw().getAttribute('aria-checked')).toBe('false')
    })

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

// "Lock Talos settings": shown only to a bridge that reads it, off by default, and written as an ordinary owner-signed
// config.patch (the client's own patchConfig, which signs) both ways, with no passkey. Greyed while the Mac is offline.
describe('settings lock', () => {
  afterEach(() => cleanup())

  function mount(opts: {
    feature: boolean
    locked?: boolean | 'missing'
    macOnline?: boolean
    link?: boolean
    fail?: boolean
  }) {
    const client = createFakeClient()
    const s = client.store.getState()
    const features = (s.presence.features ?? []).filter((f) => f !== SETTINGS_LOCK_FEATURE)
    client.store.setState({
      presence: {
        ...s.presence,
        bridge_online: opts.macOnline ?? true,
        features: opts.feature ? [...features, SETTINGS_LOCK_FEATURE] : features,
      },
      ...(opts.link === false ? { connection: 'reconnecting' as const } : {}),
      ...(s.config
        ? {
            config:
              opts.locked === 'missing'
                ? (() => {
                    const { settings_lock: _drop, ...older } = s.config as typeof s.config & { settings_lock?: boolean }
                    return older as typeof s.config
                  })()
                : { ...s.config, settings_lock: opts.locked ?? false },
          }
        : {}),
    } as never)
    const patch = opts.fail
      ? vi.spyOn(client, 'patchConfig').mockRejectedValue(new Error('nope'))
      : vi.spyOn(client, 'patchConfig').mockResolvedValue(undefined as never)
    render(
      <ClientProvider client={client}>
        <SettingsLockSwitch />
      </ClientProvider>,
    )
    return { patch }
  }

  describe('Lock Talos settings', () => {
    it('is not offered to a bridge that does not read it', () => {
      mount({ feature: false })
      expect(screen.queryByText(SETTINGS_LOCK_LABEL)).toBeNull()
    })

    it('is off by default, with the exact label, and turns on and off by an ordinary config patch', async () => {
      const { patch } = mount({ feature: true })
      const sw = screen.getByRole('switch', { name: SETTINGS_LOCK_LABEL })
      expect(sw.getAttribute('aria-checked')).toBe('false')
      await act(async () => userEvent.click(sw))
      expect(patch).toHaveBeenLastCalledWith({ settings_lock: true })
      cleanup()
      const again = mount({ feature: true, locked: true })
      const on = screen.getByRole('switch', { name: SETTINGS_LOCK_LABEL })
      expect(on.getAttribute('aria-checked')).toBe('true')
      await act(async () => userEvent.click(on))
      expect(again.patch).toHaveBeenLastCalledWith({ settings_lock: false })
    })

    it.each([
      ['the Mac is offline', { macOnline: false }, /has to be online/],
      ['this device reconnects', { link: false }, /once you/],
    ])('greyed while %s, and says so', (_n, over, why) => {
      mount({ feature: true, ...over })
      expect((screen.getByRole('switch', { name: SETTINGS_LOCK_LABEL }) as HTMLButtonElement).disabled).toBe(true)
      expect(screen.getByText(why)).toBeTruthy()
    })

    it('an older config without the key reads as off', () => {
      mount({ feature: true, locked: 'missing' })
      expect(screen.getByRole('switch', { name: SETTINGS_LOCK_LABEL }).getAttribute('aria-checked')).toBe('false')
    })

    it('a refused change says so as an alert, and the switch stays where the saved config is', async () => {
      mount({ feature: true, fail: true })
      const sw = screen.getByRole('switch', { name: SETTINGS_LOCK_LABEL })
      await act(async () => userEvent.click(sw))
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(sw.getAttribute('aria-checked')).toBe('false')
    })
  })
})

// Phone controls added with trust mode: the permission-relay switch (Health) and the work wording and retention (Work
// systems). Against the in-memory fake client. None of them asks for a passkey (owner ruling 2026-11-14), trust mode or not.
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
    it('shows the saved state, and a change saves as one signed patch with no passkey', async () => {
      stubStatus()
      const client = setup()
      withConfig(client, { permission_relay: false })
      renderWith(<Approvals />, client, '/settings/privacy-sharing')
      const row = screen.getByTestId('permission-relay-state')
      expect(row.textContent).toMatch(/Show questions as cards: Off/)
      const sw = within(row).getByRole('switch')
      expect(sw.getAttribute('aria-checked')).toBe('false')
      fireEvent.click(sw)
      await waitFor(() => expect(client.store.getState().config?.permission_relay).toBe(true))
      expect(client.sent.at(-1)).toMatchObject({ type: 'config.patch', patch: { permission_relay: true } })
      expect(client.sent.at(-1)).not.toHaveProperty('stepup_token')
      expect((await screen.findByRole('status')).textContent).toMatch(/Restart the agent/)
      expect(
        within(screen.getByTestId('permission-relay-state')).getByRole('switch').getAttribute('aria-checked'),
      ).toBe('true')
    })

    // 2026-11-03: the app said On while Claude Code, started with the relay off, never sent a prompt to Talos.
    const stubBeat = (declared: boolean | undefined) =>
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            ...statusOf(),
            beat: { ...statusOf().beat, ...(declared === undefined ? {} : { permission_relay_declared: declared }) },
          }),
          text: async () => '',
        }),
      )

    it('saved On but the running session did not declare it: says "On after restart" and where to restart', async () => {
      stubBeat(false)
      const client = setup()
      withConfig(client, { permission_relay: true })
      renderWith(<Approvals />, client, '/settings/privacy-sharing')
      const row = screen.getByTestId('permission-relay-state')
      await waitFor(() => expect(row.textContent).toMatch(/Show questions as cards: On after restart/))
      expect(row.textContent).toMatch(/Restart my agent/)
      // not every session was started by the Mac app (its menu item is then off): the terminal way is named too
      expect(row.textContent).toMatch(/Restart my agent/)
      expect(row.textContent).not.toMatch(/cards: On(?! after)/)
    })

    it('saved On and the running session declared it: plain On', async () => {
      stubBeat(true)
      const client = setup()
      withConfig(client, { permission_relay: true })
      renderWith(<Approvals />, client, '/settings/privacy-sharing')
      await waitFor(() => expect(fetch).toHaveBeenCalled())
      await act(async () => {})
      expect(screen.getByTestId('permission-relay-state').textContent).toMatch(/cards: On(?! after)/)
    })

    it('a refused change shows the reason and the switch goes back', async () => {
      stubStatus()
      const client = setup()
      withConfig(client, { permission_relay: false })
      client.patchConfig = async () => {
        throw new Error('Your Mac said no')
      }
      renderWith(<Approvals />, client, '/settings/privacy-sharing')
      fireEvent.click(within(screen.getByTestId('permission-relay-state')).getByRole('switch'))
      expect((await screen.findByRole('alert')).textContent).toMatch(/Your Mac said no/)
      expect(
        within(screen.getByTestId('permission-relay-state')).getByRole('switch').getAttribute('aria-checked'),
      ).toBe('false')
    })

    it('with the Mac offline (this device connected) the switch is disabled and says the Mac is offline', async () => {
      stubStatus()
      const client = setup({ macOffline: true })
      withConfig(client, { permission_relay: true })
      renderWith(<Approvals />, client, '/settings/privacy-sharing')
      const row = screen.getByTestId('permission-relay-state')
      expect(within(row).getByRole('switch').hasAttribute('disabled')).toBe(true)
      expect(row.textContent).toMatch(/is offline, so this can’t change now/)
    })

    it('with this device not connected the switch is disabled and says so, never that the Mac is offline', async () => {
      stubStatus()
      const client = setup({ macOffline: true }) // the last word about the Mac, from before the drop: not current
      withConfig(client, { permission_relay: true })
      client.store.setState({ connection: 'offline' } as never)
      renderWith(<Approvals />, client, '/settings/privacy-sharing')
      const row = screen.getByTestId('permission-relay-state')
      expect(within(row).getByRole('switch').hasAttribute('disabled')).toBe(true)
      expect(row.textContent).toContain(NOT_CONNECTED_LINE)
      expect(row.textContent).not.toMatch(/is offline/)
    })
  })

  describe('Health: this device not connected', () => {
    it('the header never says the Mac is offline from a stale presence, and says its status is from before', async () => {
      stubStatus()
      const client = setup({ macOffline: true }) // last heard: Mac offline, then this device lost its connection
      client.store.setState({ connection: 'offline' } as never)
      renderWith(<HealthScreen />, client, '/settings/health')
      const mac = await screen.findByTestId('mac-status')
      expect(mac.textContent).toContain('not known until connected')
      expect(mac.textContent).not.toMatch(/Mac (online|offline)/)
      expect(screen.getByTestId('health-not-connected').textContent).toContain(NOT_CONNECTED_LINE)
    })
  })

  describe('Work systems: wording and retention', () => {
    it('retention saves at once as one signed patch, with no passkey', async () => {
      const client = setup()
      renderWith(<WorkWording readOnly={false} />, client, '/settings/integrations')
      fireEvent.change(screen.getByLabelText('Events from work systems'), { target: { value: 'buffer' } })
      await waitFor(() => expect(client.store.getState().config?.work.retention).toBe('buffer'))
      expect(client.sent.at(-1)).toMatchObject({ type: 'config.patch', patch: { work: { retention: 'buffer' } } })
      expect(client.sent.at(-1)).not.toHaveProperty('stepup_token')
    })

    it('read-only (Mac offline): every control is disabled', () => {
      renderWith(<WorkWording readOnly />, setup(), '/settings/integrations')
      for (const el of [
        screen.getByLabelText('What to call work systems'),
        screen.getByLabelText('Note shown before connecting one'),
        screen.getByLabelText('Events from work systems'),
      ])
        expect(el.hasAttribute('disabled')).toBe(true)
    })
  })
})

// Trust mode as a Settings toggle (docs/SECURITY.md "Trust mode"): on and off are ordinary owner-signed patches with no
// passkey (owner ruling 2026-11-14), a refusal shows its reason and the switch goes back, and an older relay's "not a setting
// I know" reads as that, not as a crash. Against the in-memory fake client.
describe('trust toggle', () => {
  afterEach(cleanup)
  const withConfig = (client: ReturnType<typeof setup>, over: Record<string, unknown>) =>
    client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, ...over } } : s))
  const sw = () => screen.getByRole('switch', { name: /Fewer questions/ })

  describe('Settings: trust mode switch', () => {
    it('says what it changes in one line, never mentions a passkey or Face ID, and starts Off on a config without trust_mode', () => {
      renderWith(<TrustModeSwitch />, setup(), '/settings/account')
      expect(sw().getAttribute('aria-checked')).toBe('false')
      const text = screen.getByTestId('trust-mode-state').textContent
      expect(text).toMatch(/without a card/)
      expect(text).toMatch(/sends or posts in your name, spends money or deletes for good/)
      expect(text).toMatch(/after your agent restarts/)
      expect(text).toMatch(/If your Mac is set to "Ask me", those questions stay too/)
      expect(text).not.toMatch(/passkey|face id/i)
    })

    it('on: one signed config.patch, no passkey, then the config says on', async () => {
      const client = setup()
      renderWith(<TrustModeSwitch />, client, '/settings/account')
      fireEvent.click(sw())
      await waitFor(() => expect(client.store.getState().config?.trust_mode).toBe(true))
      const frame = client.sent.at(-1) as Record<string, unknown>
      expect(frame).toMatchObject({ type: 'config.patch', patch: { trust_mode: true } })
      expect(frame).not.toHaveProperty('stepup_token')
      expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
      expect(sw().getAttribute('aria-checked')).toBe('true')
      expect(screen.getByTestId('trust-mode-state').textContent).not.toMatch(/passkey|face id/i)
    })

    it('off: the key leaves the config', async () => {
      const client = setup()
      withConfig(client, { trust_mode: true })
      renderWith(<TrustModeSwitch />, client, '/settings/account')
      expect(sw().getAttribute('aria-checked')).toBe('true')
      fireEvent.click(sw())
      await waitFor(() => expect('trust_mode' in (client.store.getState().config ?? {})).toBe(false))
      expect(sw().getAttribute('aria-checked')).toBe('false')
    })

    it('an older relay or Mac that does not know the setting: a plain sentence, still Off', async () => {
      const client = setup()
      client.patchConfig = async () => {
        throw new TalosClientError('config_field_forbidden', 'field not allowed: trust_mode')
      }
      renderWith(<TrustModeSwitch />, client, '/settings/account')
      fireEvent.click(sw())
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /on your Mac and your server.*If someone else runs/,
      )
      expect(sw().getAttribute('aria-checked')).toBe('false')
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

    it('Mac offline: the switch is disabled and says why (the change goes through the Mac)', () => {
      renderWith(<TrustModeSwitch />, setup({ macOffline: true }), '/settings/account')
      expect(sw().hasAttribute('disabled')).toBe(true)
      expect(screen.getByTestId('trust-mode-state').textContent).toMatch(/Mac has to be online/)
    })

    it('a trust_mode value this build cannot read shows Off (and the page does not throw)', () => {
      const client = setup()
      withConfig(client, { trust_mode: 'maybe' })
      renderWith(<TrustModeSwitch />, client, '/settings/account')
      expect(sw().getAttribute('aria-checked')).toBe('false')
    })
  })
})

// Settings -> "Always allowed" (always-allow.ts): shown only to a bridge that reads the list, it lists the allowed send kinds
// with the day each was added, and Remove / Remove all write the WHOLE list back through the client's own patchConfig (an
// owner-signed config.patch). Greyed while the Mac is offline or this device is not connected.
describe('always allowed', () => {
  afterEach(() => cleanup())

  const ADDED = '2026-03-04T12:00:00.000Z'

  function mount(opts: {
    feature: boolean
    list?: AlwaysAllowEntryT[] | 'missing'
    tools?: AlwaysToolEntryT[]
    /** The bridge says it keeps tool rules (default: when `tools` is given). */
    toolsFeature?: boolean
    macOnline?: boolean
    link?: boolean
    fail?: boolean
  }) {
    const client = createFakeClient()
    const s = client.store.getState()
    const features = (s.presence.features ?? []).filter((f) => f !== ALWAYS_ALLOW_FEATURE)
    if (!s.config) throw new Error('the fake client has no config')
    const { always_allow: _drop, ...older } = s.config
    client.store.setState({
      presence: {
        ...s.presence,
        bridge_online: opts.macOnline ?? true,
        features: [
          ...(opts.feature ? [...features, ALWAYS_ALLOW_FEATURE] : features),
          ...((opts.toolsFeature ?? opts.tools !== undefined) ? [ALWAYS_ALLOW_TOOLS_FEATURE] : []),
        ],
      },
      ...(opts.link === false ? { connection: 'reconnecting' as const } : {}),
      config:
        opts.list === 'missing'
          ? older
          : {
              ...s.config,
              timezone: 'UTC',
              always_allow: opts.list ?? [],
              ...(opts.tools ? { always_allow_tools: opts.tools } : {}),
            },
    } as never)
    if (opts.fail) client.failNextPatchWith('config_conflict')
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
    it('lists the new action kinds by name, and Remove writes the rest of the list', async () => {
      const list: AlwaysAllowEntryT[] = [
        { kind: 'generic', destination: null },
        { kind: 'schedule', destination: null },
        { kind: 'config', destination: null },
      ]
      const client = mount({ feature: true, list })
      for (const name of ['Approvals', 'Schedule changes', 'Settings changes'])
        expect(screen.getByText(name)).toBeTruthy()
      await userEvent.click(
        within(screen.getByTestId('always-allowed').querySelector('[data-kind="schedule"]') as HTMLElement).getByRole(
          'button',
          { name: /remove/i },
        ),
      )
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      expect(patches(client)[0]).toMatchObject({ patch: { always_allow: list.filter((e) => e.kind !== 'schedule') } })
    })

    it('is hidden from a bridge that does not read the list', () => {
      mount({ feature: false, list: TWO })
      expect(screen.queryByText(ALWAYS_ALLOWED_TITLE)).toBeNull()
      expect(screen.queryByTestId('always-allowed')).toBeNull()
    })

    it('Remove sends the whole list minus that kind, as one signed config.patch', async () => {
      const client = mount({ feature: true, list: TWO })
      await userEvent.click(screen.getByRole('button', { name: 'Remove emails' }))
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      const frame = patches(client)[0] as Record<string, unknown>
      expect(frame.patch).toEqual({ always_allow: [{ kind: 'publish', destination: null }] })
      expect(frame).not.toHaveProperty('stepup_token')
      expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1))
      expect(client.store.getState().config?.always_allow).toEqual([{ kind: 'publish', destination: null }])
    })

    it('Remove all sends [] and the empty line comes back', async () => {
      const client = mount({ feature: true, list: TWO })
      await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow: [] })
      await waitFor(() => expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_EMPTY))
    })

    it('a refused change shows why in an alert, and the list stays as saved', async () => {
      const client = mount({ feature: true, list: TWO, fail: true })
      await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
      expect((await screen.findByRole('alert')).textContent).not.toBe('')
      expect(screen.getAllByRole('listitem')).toHaveLength(2)
      expect(client.store.getState().config?.always_allow).toHaveLength(2)
    })

    it('Mac offline: the buttons are greyed and say why; nothing is sent', async () => {
      const client = mount({ feature: true, list: TWO, macOnline: false })
      const spy = vi.spyOn(client, 'patchConfig')
      for (const b of screen.getAllByRole('button')) expect(b.hasAttribute('disabled')).toBe(true)
      expect(screen.getByTestId('always-allowed').textContent).toMatch(/has to be online/)
      await act(async () => screen.getByRole('button', { name: 'Remove all' }).click())
      expect(spy).not.toHaveBeenCalled()
    })
  })

  const RULE_A: AlwaysToolEntryT = { tool: 'Bash', content: 'git status', scope: 'main', added_at: ADDED }
  const RULE_B: AlwaysToolEntryT = { tool: 'Read', content: '/a/b.txt', scope: 'research', added_at: ADDED }

  describe('Settings: Always allowed, tool rules', () => {
    it('lists each rule in the card words with its scope, the thread by name', () => {
      const client = mount({ feature: true, tools: [RULE_A, RULE_B] })
      const rows = screen.getAllByRole('listitem')
      expect(rows.map((r) => r.getAttribute('data-tool-rule'))).toEqual(['Bash', 'Read'])
      expect(rows[0]?.textContent).toMatch(/^Run `git status`In the main agent · Added .*2026/)
      expect(rows[1]?.textContent).toMatch(/^Use Read on `\/a\/b.txt`In research/) // no thread of that id here: its id
      expect(ALWAYS_ALLOWED_TOOLS_HELP).toMatch(/apply from the next start of the session they belong to/)
      expect(ALWAYS_ALLOWED_TOOLS_HELP).toMatch(/a rule you remove stops from that start too/)
      expect(ALWAYS_ALLOWED_TOOLS_HELP).toMatch(/running keeps what it has until it ends/)
      expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_TOOLS_HELP)
      act(() =>
        client.store.setState((s) => ({
          config: s.config && {
            ...s.config,
            threads: s.config.threads.map((t) => ({ ...t, id: 'research', name: 'Lab work' })),
          },
        })),
      )
      expect(rows[1]?.textContent).toContain('In Lab work')
    })

    it('a broad rule gets its plain warning in the row and a distinct look; a narrow one has neither', () => {
      const broad: AlwaysToolEntryT = { tool: 'Bash', content: 'python:*', scope: 'main', added_at: ADDED }
      mount({ feature: true, tools: [RULE_A, broad] })
      const rows = screen.getAllByRole('listitem')
      expect(rows[0]?.hasAttribute('data-tool-rule-broad')).toBe(false)
      expect(rows[0]?.textContent).not.toContain('ANY')
      expect(rows[1]?.hasAttribute('data-tool-rule-broad')).toBe(true)
      expect(rows[1]?.textContent).toContain('Run any command starting with `python`')
      expect(rows[1]?.textContent).toContain('Always allow lets the agent run ANY Python command')
    })

    it('Remove sends the whole tool list minus that rule, and leaves the kinds alone', async () => {
      const client = mount({ feature: true, list: TWO, tools: [RULE_A, RULE_B] })
      await userEvent.click(screen.getByRole('button', { name: /^Remove: Run `git status` In the main agent/ }))
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      const frame = patches(client)[0] as Record<string, unknown>
      expect(frame.patch).toEqual({ always_allow_tools: [RULE_B] })
      expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
      await waitFor(() => expect(client.store.getState().config?.always_allow_tools).toEqual([RULE_B]))
      expect(client.store.getState().config?.always_allow).toHaveLength(2)
    })

    it('the same rule in another scope is its own row: Remove takes only the one tapped', async () => {
      const other: AlwaysToolEntryT = { ...RULE_A, scope: 'research' }
      const client = mount({ feature: true, tools: [RULE_A, other] })
      await userEvent.click(screen.getAllByRole('button', { name: /^Remove: Run `git status`/ })[1] as HTMLElement)
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow_tools: [RULE_A] })
    })

    it('Remove all covers the tool rules too, in the same patch', async () => {
      const client = mount({ feature: true, list: TWO, tools: [RULE_A] })
      await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({
        always_allow: [],
        always_allow_tools: [],
      })
      await waitFor(() => expect(screen.getByTestId('always-allowed').textContent).toContain(ALWAYS_ALLOWED_EMPTY))
    })

    it('a bridge that does not keep tool rules: they are not shown, and Remove all does not name the key', async () => {
      const client = mount({ feature: true, list: TWO, tools: [RULE_A], toolsFeature: false })
      expect(screen.getAllByRole('listitem')).toHaveLength(2)
      await userEvent.click(screen.getByRole('button', { name: 'Remove all' }))
      await waitFor(() => expect(patches(client)).toHaveLength(1))
      expect((patches(client)[0] as Record<string, unknown>).patch).toEqual({ always_allow: [] })
    })

    it('a refused Remove shows why and the rule stays', async () => {
      const client = mount({ feature: true, tools: [RULE_A], fail: true })
      await userEvent.click(screen.getByRole('button', { name: /^Remove: Run/ }))
      expect((await screen.findByRole('alert')).textContent).not.toBe('')
      expect(client.store.getState().config?.always_allow_tools).toEqual([RULE_A])
    })
  })
})
