// WP-I3b web: Settings -> "Use the iPhone share sheet" inside the Capacitor shell. A fake window.Capacitor stands in for
// the shell; the relay is a fake fetch that remembers tokens.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildConfig } from '../../../mobile/capacitor.config'
import { ShareTokensPanel } from '../../src/features/share/index.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createHttp } from '../../src/lib/http.ts'

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
beforeEach(() => localStorage.clear())
afterEach(cleanup)

const DEVICE = 'd_abcdefghijklmnopqrst'
const SECRET = (n: number) => `talos_share_${String(n).repeat(43)}`

function relay(opts: { failDelete?: boolean } = {}) {
  type Tok = Record<string, unknown>
  const list: Tok[] = []
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = []
  let n = 0
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = String(url)
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    calls.push({ method, path, body })
    if (method === 'GET') return Response.json(list)
    if (method === 'POST') {
      n += 1
      const t = {
        id: `sh_01JBF3V7Q8K2M4N6P8R0S2T4${n}A`,
        label: body?.label,
        device_id: DEVICE,
        scopes: body?.scopes,
        created_at: '2026-10-30T15:00:00.000Z',
        last_used_at: null,
        last_used_net: null,
        revoked_at: null,
      }
      list.push(t)
      return Response.json({ token: t, secret: SECRET(n) })
    }
    if (opts.failDelete) return Response.json({ error: 'unavailable' }, { status: 503 })
    const id = path.split('/').pop()
    const i = list.findIndex((t) => t.id === id)
    if (i >= 0) list.splice(i, 1)
    return new Response(null, { status: 204 })
  })
  return { fn, calls, list }
}

function shell(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; args: unknown }> = []
  const plugin = {
    setToken: async (a: unknown) => void calls.push({ method: 'setToken', args: a }),
    clearToken: async (a: unknown) => void calls.push({ method: 'clearToken', args: a }),
    ...overrides,
  }
  const scope = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosShare: plugin } },
  }
  return { scope, calls }
}

function panel(r: ReturnType<typeof relay>, scope: unknown, deviceId: string | null = DEVICE) {
  render(
    <ClientProvider client={createFakeClient()}>
      <ShareTokensPanel
        http={createHttp(r.fn as unknown as typeof fetch)}
        currentDeviceId={deviceId}
        nativeScope={scope}
      />
    </ClientProvider>,
  )
}

const sheetSwitch = () => screen.findByRole('switch', { name: /iPhone share sheet/i })

describe('iPhone share sheet switch', () => {
  it('on (photos and files default to on, audit D50): one token on the relay, one setToken({token, scopes}) and no relay field', async () => {
    const r = relay()
    const s = shell()
    panel(r, s.scope)
    await userEvent.click(await sheetSwitch())
    await waitFor(() => expect(s.calls).toHaveLength(1))
    expect(r.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    expect(r.calls.find((c) => c.method === 'POST')?.body).toEqual({
      label: 'iPhone share sheet',
      scopes: ['text', 'files'],
    })
    expect(s.calls[0]).toEqual({ method: 'setToken', args: { token: SECRET(1), scopes: ['text', 'files'] } })
    await waitFor(async () => expect((await sheetSwitch()).getAttribute('aria-checked')).toBe('true'))
    // The secret is not shown on the page (the shell holds it).
    expect(document.body.textContent).not.toContain(SECRET(1))
  })

  it('reads on from the relay after the page forgot everything, and off/on leaves exactly one live token', async () => {
    const r = relay()
    const s = shell()
    panel(r, s.scope)
    await userEvent.click(await sheetSwitch())
    await waitFor(() => expect(s.calls).toHaveLength(1))
    cleanup()
    localStorage.clear() // the page forgot; the relay still has the first token
    panel(r, s.scope)
    await waitFor(async () => expect((await sheetSwitch()).getAttribute('aria-checked')).toBe('true'))
    await userEvent.click(await sheetSwitch()) // off
    await waitFor(() => expect(r.list).toHaveLength(0))
    await userEvent.click(await sheetSwitch()) // on again
    await waitFor(() => expect(s.calls.map((c) => c.method)).toEqual(['setToken', 'clearToken', 'setToken']))
    expect(r.list).toHaveLength(1)
  })

  it('files switch turned off: the token is text only', async () => {
    const r = relay()
    const s = shell()
    panel(r, s.scope)
    await userEvent.click(await screen.findByRole('switch', { name: /photos and files/i }))
    await userEvent.click(await sheetSwitch())
    await waitFor(() => expect(s.calls).toHaveLength(1))
    expect(s.calls[0]?.args).toEqual({ token: SECRET(1), scopes: ['text'] })
  })

  it('the shell refusing the token revokes it again and says so', async () => {
    const r = relay()
    const s = shell({
      setToken: async () => {
        throw new Error('nope')
      },
    })
    panel(r, s.scope)
    await userEvent.click(await sheetSwitch())
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(r.list).toHaveLength(0)
  })
  it('turning it off clears the Keychain even when the relay revoke fails (the phone fails closed)', async () => {
    const opts = { failDelete: false }
    const r = relay(opts)
    const s = shell()
    panel(r, s.scope)
    await userEvent.click(await sheetSwitch())
    await waitFor(async () => expect((await sheetSwitch()).getAttribute('aria-checked')).toBe('true'))
    opts.failDelete = true
    await userEvent.click(await sheetSwitch())
    expect(await screen.findByRole('alert')).toBeTruthy()
    // The relay still has the token, so the extension can still send with it unless the Keychain copy is gone.
    expect(s.calls.map((c) => c.method)).toEqual(['setToken', 'clearToken'])
  })

  it('before the device id is known, two taps never leave two live sheet tokens', async () => {
    const r = relay()
    const s = shell()
    panel(r, s.scope, null) // useTalos().deviceId is null until the socket has the device key
    await userEvent.click(await sheetSwitch())
    await waitFor(() => expect(s.calls.map((c) => c.method)).toEqual(['setToken']))
    await waitFor(async () => expect((await sheetSwitch()).hasAttribute('disabled')).toBe(false))
    await userEvent.click(await sheetSwitch())
    await waitFor(() => expect(s.calls.length).toBeGreaterThanOrEqual(2))
    expect(r.list.filter((t) => t.label === 'iPhone share sheet')).toHaveLength(1)
  })
})

describe('the share secret and the Capacitor debug log', () => {
  it('the shell config turns Capacitor logging off, so setToken never prints the secret', () => {
    const cfg = buildConfig({ TALOS_RELAY_URL: 'https://relay.example.com' }) as {
      loggingBehavior?: string
      ios?: { loggingBehavior?: string }
    }
    expect(cfg.ios?.loggingBehavior ?? cfg.loggingBehavior).toBe('none')
  })
})
