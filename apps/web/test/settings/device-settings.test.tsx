import { ALWAYS_ALLOW_FEATURE, SETTINGS_PLACES, STOCK_THEMES } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginPage } from '../../src/features/auth/LoginPage.tsx'
import { useSession } from '../../src/features/auth/session.ts'
import { LOOK_PREF_KEY, setLook } from '../../src/features/look/lookPref.ts'
import { DeviceRow } from '../../src/features/settings/DeviceRow.tsx'
import { RestoreDeviceDefaults } from '../../src/features/settings/RestoreDeviceDefaults.tsx'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { SwitchMacRow } from '../../src/features/settings/SwitchMacRow.tsx'
import { AccountSection, AppearanceSection } from '../../src/features/settings/sections.tsx'
import { ThemeSync } from '../../src/features/settings/ThemeSync.tsx'
import { getChatWidth, setChatWidth } from '../../src/lib/chatWidth.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { changedDevicePrefs, restoreDevicePrefs } from '../../src/lib/devicePrefs.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import {
  applyTheme,
  getCodeFont,
  getCodeSize,
  getStockTheme,
  getTextSize,
  getTheme,
  pickStockTheme,
  resetThemeFromUrl,
  setCodeFont,
  setCodeSize,
  setStockTheme,
} from '../../src/lib/theme.ts'
import { getWrapDefault, setWrapDefault } from '../../src/lib/wrapPref.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

// Settings, Account, Devices: which row is this session's device, and how "last used" reads. Real components and the real
// /api/devices parser path; only the network is stubbed.
describe('device row', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    useSession.setState({ status: 'authed', me: null, offline: false })
  })

  const A = 'd_aaaaaaaaaaaaaaaaaaaa'
  const B = 'd_bbbbbbbbbbbbbbbbbbbb'
  const dev = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    pubkey_jwk: {},
    pinned: true,
    revoked: false,
    created_at: '2026-10-01T00:00:00.000Z',
    last_used_at: null,
    ...extra,
  })
  const me = (device_id?: string) => ({
    ...(device_id ? { device_id } : {}),
    device_pinned: true,
    has_passkey: true,
    rp_id: 'relay.example.com',
    version: 'test',
    bridge_online: true,
  })

  function mount(
    list: unknown[] | (() => Promise<Response>),
    session: ReturnType<typeof me>,
    localKeyId: string | null = null,
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        typeof list === 'function'
          ? list
          : async () =>
              new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } }),
      ),
    )
    useSession.setState({ status: 'authed', me: session, offline: false })
    const client = createFakeClient()
    client.store.setState((s) => ({ ...s, deviceId: localKeyId }))
    render(
      <ClientProvider client={client}>
        <StorageProvider storage={createMemoryStorage()}>
          <MemoryRouter>
            <AccountSection readOnly={false} />
          </MemoryRouter>
        </StorageProvider>
      </ClientProvider>,
    )
    return client
  }

  describe('Account: which row is this device', () => {
    it('marks the device the relay attached to this session, by id', async () => {
      mount([dev(A, 'Phone'), dev(B, 'Phone')], me(B)) // the same name: only the id tells them apart
      const rows = await screen.findAllByTestId('device-row')
      expect(within(rows[0] as HTMLElement).queryByText('This device')).toBeNull()
      expect(within(rows[1] as HTMLElement).getByText('This device')).toBeTruthy()
    })

    it('a different key left in this browser does not decide it: the relay session does', async () => {
      mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(A), B)
      const rows = await screen.findAllByTestId('device-row')
      expect(within(rows[0] as HTMLElement).getByText('This device')).toBeTruthy()
      expect(within(rows[1] as HTMLElement).queryByText('This device')).toBeNull()
    })

    it('an older relay that names no device marks nothing, and the list still shows', async () => {
      mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
      expect((await screen.findAllByTestId('device-row')).length).toBe(2)
      expect(screen.queryByText('This device')).toBeNull()
    })
  })

  describe("Account: Remove on this browser's own row", () => {
    // The relay names no device (an older relay, or a cached `me` from before it did). The browser still knows its own key.
    const own = async (rowName: string) => {
      const rows = await screen.findAllByTestId('device-row')
      const row = rows.find((r) => within(r).queryByText(rowName)) as HTMLElement
      await userEvent.click(within(row).getByRole('button', { name: /Remove/ }))
    }
    const revokeCalls = () =>
      (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).includes('/revoke'))

    it('with me.device_id missing it still asks first, and nothing is revoked before the answer', async () => {
      mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
      await own('Phone')
      expect(await screen.findByText('Remove this device?')).toBeTruthy()
      expect(screen.getByText(/You are on this device right now/)).toBeTruthy()
      expect(revokeCalls().length).toBe(0)
      // and the marker is still the relay's alone: it names nothing
      expect(screen.queryByText('This device')).toBeNull()
    })

    it('confirming signs this browser out here: the revoke is sent, the client stops and the session is cleared', async () => {
      const client = mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
      const close = vi.spyOn(client, 'close')
      await own('Phone')
      await userEvent.click(await screen.findByRole('button', { name: 'Remove this device' }))
      await waitFor(() => expect(useSession.getState().status).not.toBe('authed'))
      expect(revokeCalls().length).toBe(1)
      expect(String(revokeCalls()[0]?.[0])).toContain(A)
      expect(close).toHaveBeenCalledTimes(1)
    })

    it("another device's row asks first (a revoke can't be undone), then revokes it with no sign-out here", async () => {
      mount([dev(A, 'Phone'), dev(B, 'Laptop')], me(undefined), A)
      await own('Laptop')
      expect(await screen.findByText('Remove Laptop?')).toBeTruthy()
      expect(revokeCalls().length).toBe(0)
      // the sheet's button names the device it revokes, never "this device"
      await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove Laptop' }))
      await waitFor(() => expect(revokeCalls().length).toBe(1))
      expect(String(revokeCalls()[0]?.[0])).toContain(B)
      expect(useSession.getState().status).toBe('authed')
    })
  })

  describe('DeviceRow', () => {
    const row = (d: ReturnType<typeof dev>, isThisDevice = false) =>
      render(<DeviceRow device={d as never} isThisDevice={isThisDevice} onRevoke={() => {}} />)

    it('a removed device offers no Remove and says Removed', () => {
      row(dev(A, 'Gone', { revoked: true }))
      expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
      expect(screen.getByText('Removed')).toBeTruthy()
    })
  })

  it('recovers the device list after a failed reconnect can be retried', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('Offline'))
      .mockRejectedValueOnce(new Error('Relay unavailable'))
      .mockResolvedValue(Response.json([dev(A, 'Phone')]))
    mount(request, me(A))
    await screen.findByText("Couldn't load your devices.")
    fireEvent(window, new Event('online'))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('This device')).toBeTruthy()
    expect(screen.queryByText("Couldn't load your devices.")).toBeNull()
  })
})

// Settings > Appearance > "Restore this device's defaults": lists what differs, disabled when nothing does, and puts it all back.
describe('restore device defaults', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    cleanup()
    localStorage.clear()
    document.documentElement.removeAttribute('style')
  })

  it('what is chosen for this device is there after a reload', () => {
    setChatWidth('full')
    setCodeSize(18)
    setCodeFont('menlo')
    setWrapDefault(true)
    setLook('plain')
    document.documentElement.removeAttribute('style')
    applyTheme()
    const css = document.documentElement.style
    expect([css.getPropertyValue('--chat-w'), css.getPropertyValue('--code-size')]).toEqual(['100%', '18px'])
    expect([getCodeFont(), getWrapDefault(), localStorage.getItem(LOOK_PREF_KEY)]).toEqual(['menlo', true, 'plain'])
    setLook('amphora')
    localStorage.setItem('talos-chat-width', 'huge') // a width this build does not know
    expect(getChatWidth()).toBe('comfortable')
  })

  describe('registry', () => {
    it('restores the defaults, repaints, and tells other readers', () => {
      localStorage.setItem('talos-text-size', 'largest')
      localStorage.setItem('talos-theme', 'dark')
      localStorage.setItem('talos-code-size', '18')
      localStorage.setItem('talos-chat-width', 'full')
      localStorage.setItem('talos-sidebar-collapsed', '1')
      const heard: string[] = []
      const on = (e: Event) => heard.push((e as StorageEvent).key ?? 'all')
      window.addEventListener('storage', on)
      const keymap = vi.fn()
      window.addEventListener('keymap:changed', keymap)
      act(() => restoreDevicePrefs())
      window.removeEventListener('storage', on)
      window.removeEventListener('keymap:changed', keymap)
      expect(getTextSize()).toBe('default')
      expect(getTheme()).toBe('system')
      expect(getCodeSize()).toBe(12)
      expect(getChatWidth()).toBe('comfortable')
      expect(localStorage.getItem('talos-sidebar-collapsed')).toBeNull()
      expect(heard).toContain('talos-sidebar-collapsed')
      expect(keymap).toHaveBeenCalled()
      expect(changedDevicePrefs()).toEqual([])
      expect(document.documentElement.style.fontSize).toBe('')
    })
    it('leaves keys that are not preferences alone', () => {
      localStorage.setItem('talos-device-key', 'secret')
      localStorage.setItem('talos-theme', 'dark')
      act(() => restoreDevicePrefs())
      expect(localStorage.getItem('talos-device-key')).toBe('secret')
    })
  })

  describe('the button', () => {
    it('asks first, listing what will change, and restores on confirm', async () => {
      localStorage.setItem('talos-text-size', 'large')
      localStorage.setItem('talos-code-size', '16')
      render(<RestoreDeviceDefaults />)
      await userEvent.click(screen.getByRole('button', { name: /Restore this device/ }))
      const dlg = screen.getByRole('dialog')
      expect(within(dlg).getByText('Text size')).toBeTruthy()
      expect(within(dlg).getByText('Code size')).toBeTruthy()
      expect(getTextSize()).toBe('large') // nothing yet
      await userEvent.click(within(dlg).getByRole('button', { name: 'Restore defaults' }))
      expect(getTextSize()).toBe('default')
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })
})

describe('switch mac', () => {
  afterEach(cleanup)

  const shell = (plugin: Record<string, () => Promise<unknown>>) => ({
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosRelay: plugin } },
  })

  it("opens the iPhone app's own list of Macs and tells it nothing", async () => {
    const openMacs = vi.fn(async () => undefined)
    const macInfo = async () => ({ name: 'Mac', several: true })
    render(<SwitchMacRow scope={shell({ macInfo, openMacs })} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Your Macs' }))
    await waitFor(() => expect(openMacs).toHaveBeenCalledOnce())
    expect(openMacs).toHaveBeenCalledWith()
  })

  it('shows no button in an app that has only the old scanner, whose scan would erase the paired Mac', async () => {
    const openAddRelay = vi.fn(async () => undefined)
    const { container } = render(<SwitchMacRow scope={shell({ openAddRelay })} />)
    await new Promise((r) => setTimeout(r, 0))
    expect(container.innerHTML).toBe('')
    expect(openAddRelay).not.toHaveBeenCalled()
  })
})

// Settings > Appearance > Theme: the owner picks one of the five stock themes. The pick is written to the owner's config
// (so every device follows) and applied at once; Default goes back to talos. Light/dark/system stays a per-device choice.
describe('theme picker', () => {
  const root = () => document.documentElement
  const accent = () => root().style.getPropertyValue('--accent')
  const paper = STOCK_THEMES.find((t) => t.name === 'paper') as (typeof STOCK_THEMES)[number]
  const hearth = STOCK_THEMES.find((t) => t.name === 'hearth') as (typeof STOCK_THEMES)[number]

  beforeEach(() => {
    localStorage.clear()
    root().removeAttribute('style')
    root().removeAttribute('data-theme')
    setStockTheme('talos')
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  function mount(initial?: string, features?: (all: string[]) => string[]) {
    const client = createFakeClient()
    if (features)
      client.store.setState((s) => ({ presence: { ...s.presence, features: features(s.presence.features ?? []) } }))
    if (initial) client.store.setState((s) => ({ config: s.config && { ...s.config, theme: initial as never } }))
    render(
      <ClientProvider client={client}>
        <ThemeSync />
        <AppearanceSection readOnly={false} />
      </ClientProvider>,
    )
    return client
  }

  describe('theme picker', () => {
    it('choosing Paper changes the computed --accent at once and writes it to the config', async () => {
      const client = mount()
      expect(accent()).toBe('')
      await userEvent.click(screen.getByRole('radio', { name: 'Paper' }))
      expect(accent()).toBe(paper.light['--accent'])
      await waitFor(() => expect(client.store.getState().config?.theme).toBe('paper'))
      expect(screen.getByRole('radio', { name: 'Paper' }).getAttribute('aria-checked')).toBe('true')
      await userEvent.click(screen.getByRole('radio', { name: 'Hearth' }))
      expect(accent()).toBe(hearth.light['--accent'])
      await waitFor(() => expect(client.store.getState().config?.theme).toBe('hearth'))
    })

    it('a theme that arrives in the config (another device chose it) is applied here', async () => {
      const client = mount()
      act(() => client.store.setState((s) => ({ config: s.config && { ...s.config, theme: 'hearth' as never } })))
      await waitFor(() => expect(accent()).toBe(hearth.light['--accent']))
      act(() => client.store.setState((s) => ({ config: s.config && { ...s.config, theme: undefined } })))
      await waitFor(() => expect(accent()).toBe(''))
    })

    it('a real refusal (config_field_forbidden) puts the previous theme back and says so', async () => {
      const client = mount()
      client.failNextPatchWith('config_field_forbidden')
      await userEvent.click(screen.getByRole('radio', { name: 'Paper' }))
      await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
      expect(accent()).toBe('')
      expect(screen.getByRole('radio', { name: 'Talos' }).getAttribute('aria-checked')).toBe('true')
    })
  })
})

// The way back from a theme the owner cannot read: `?theme=default`. It
// repaints THIS device only. It never writes the config, and it leaves nothing behind that could write it later.
describe('theme reset', () => {
  const root = () => document.documentElement
  const accent = () => root().style.getPropertyValue('--accent')
  const byName = (n: string) => STOCK_THEMES.find((t) => t.name === n) as (typeof STOCK_THEMES)[number]
  const hearth = byName('hearth')
  const resetKeys = () => Object.keys(localStorage).filter((k) => /reset/i.test(k))

  beforeEach(() => {
    localStorage.clear()
    root().removeAttribute('style')
    pickStockTheme('talos')
    history.replaceState(null, '', '/')
  })
  afterEach(cleanup)

  describe('?theme=default', () => {
    it('shows talos at once and takes the parameter out of the address', () => {
      setStockTheme('hearth')
      expect(accent()).toBe(hearth.light['--accent'])
      history.replaceState(null, '', '/settings?theme=default&x=1#a')
      resetThemeFromUrl()
      expect(getStockTheme()).toBe('talos')
      expect(accent()).toBe('')
      expect(location.pathname + location.search + location.hash).toBe('/settings?x=1#a')
    })
  })

  describe('sign-in screen', () => {
    it('the address puts talos back on this device without writing anything', async () => {
      setStockTheme('hearth')
      const client = createFakeClient()
      const patch = vi.spyOn(client, 'patchConfig')
      render(
        <StorageProvider storage={createMemoryStorage()}>
          <ClientProvider client={client}>
            <MemoryRouter>
              <LoginPage />
            </MemoryRouter>
          </ClientProvider>
        </StorageProvider>,
      )
      history.replaceState(null, '', '/login?theme=default')
      resetThemeFromUrl()
      expect(getStockTheme()).toBe('talos')
      expect(accent()).toBe('')
      expect(patch).not.toHaveBeenCalled()
      expect(resetKeys()).toEqual([])
    })
  })
})

// Notices from the Mac send people to a Settings page by name (#2345). Each name must be one the page itself shows, so this walks
// the real SettingsScreen the way the notice says: the heading in the list, the panel under it, then the title inside the panel.
describe('notice places', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  function open() {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => (String(url).includes('/devices') ? [] : statusOf()),
        text: async () => '',
      })),
    )
    const client = setup()
    client.store.setState((s) => ({
      presence: { ...s.presence, features: [...(s.presence.features ?? []), ALWAYS_ALLOW_FEATURE] },
    }))
    renderWith(<SettingsScreen />, client, '/settings', '/settings/:section?')
  }
  /** Opens a heading of the Settings list by the words on it; its name is the first thing the link says. */
  async function openPage(title: string) {
    const list = screen.getByRole('navigation', { name: 'Settings sections' })
    const links = within(list).getAllByRole('link')
    const link = links.find((l) => l.textContent?.startsWith(title))
    if (!link) throw new Error(`Settings has no page called ${title}`)
    await userEvent.click(link)
    expect(screen.getByRole('heading', { level: 2, name: title })).toBeTruthy()
  }

  describe('the Settings pages a notice names', () => {
    it('Always allowed is where "To stop" says it is', async () => {
      const [page, panel, title, ...rest] = SETTINGS_PLACES.alwaysAllowed
      expect(rest).toEqual([])
      open()
      await openPage(page)
      await userEvent.click(within(screen.getByRole('navigation', { name: page })).getByRole('link', { name: panel }))
      const list = await screen.findByTestId('always-allowed')
      expect(within(list).getByRole('heading', { name: title })).toBeTruthy()
    })

    it('the devices are on the page the "A device was added" notice names', async () => {
      const [page, ...rest] = SETTINGS_PLACES.devices
      expect(rest).toEqual([])
      open()
      await openPage(page)
      expect(document.getElementById('devices')).not.toBeNull()
    })
  })
})
