// Settings say plainly what happened: why a page is locked, that a save is waiting or failed, and that a list is not known.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { ShareTokensPanel } from '../../src/features/share/index.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createHttp } from '../../src/lib/http.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

beforeEach(() => {
  resetAgentDraft()
  localStorage.clear()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).includes('/api/devices') ? [] : statusOf())),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Notifications: a save that waits or fails', () => {
  const control: Record<string, () => HTMLElement> = {
    'Chat notifications': () => screen.getByRole('switch', { name: 'Chat notifications' }),
    'Quiet hours': () => screen.getByRole('switch', { name: 'Quiet hours' }),
    'Show message text': () => screen.getByRole('switch', { name: /Show message text/ }),
    'Show thread names': () => screen.getByLabelText('Show thread names'),
  }
  const change = (el: HTMLElement) =>
    el.tagName === 'SELECT' ? fireEvent.change(el, { target: { value: 'all' } }) : fireEvent.click(el)

  it.each(Object.keys(control))('%s: a failed save is red and says to try again', async (name) => {
    const client = setup()
    renderWith(<NotificationsSection readOnly={false} />, client)
    client.failNextPatchWith('bad_frame', 'Could not save')
    change(control[name]!())
    const note = await screen.findByRole('alert')
    expect(note.textContent).toBe("Couldn't save. Try again.")
    expect(note.className).toContain('text-danger')
    expect(note.className).not.toContain('text-text-2')
  })

  describe('Show thread names: another choice while one is being saved', () => {
    const start = () => {
      const client = setup()
      const saves: Array<PromiseWithResolvers<void>> = []
      const patch = vi.spyOn(client, 'patchConfig').mockImplementation(() => {
        saves.push(Promise.withResolvers<void>())
        return saves.at(-1)!.promise
      })
      renderWith(<NotificationsSection readOnly={false} />, client)
      const el = control['Show thread names']!() as HTMLSelectElement
      const sent = () =>
        patch.mock.calls.map(([p]) => (p.notifications as { show_thread_names: string }).show_thread_names)
      const settle = (i: number, error?: Error) =>
        act(async () => (error ? saves[i]!.reject(error) : saves[i]!.resolve()))
      const choose = (value: string) => fireEvent.change(el, { target: { value } })
      return { client, el, sent, settle, choose }
    }

    it('goes back to the saved choice, with the reason, when the last save fails, and can be tried again', async () => {
      const { el, sent, settle, choose } = start()
      choose('all')
      choose('none')
      await settle(0)
      await settle(1, new TalosClientError('bad_frame', 'Could not save'))
      expect(sent()).toHaveLength(2)
      expect(el.value).toBe('fixed_only')
      expect(screen.getByRole('alert').textContent).toBe("Couldn't save. Try again.")
      choose('none')
      expect(sent()).toEqual(['all', 'none', 'none'])
    })
  })
})

describe('Share from other apps: the links did not load', () => {
  const token = {
    id: 'sh_01JBF3V7Q8K2M4N6P8R0S2T43K',
    label: 'Example link',
    device_id: 'd_abcdefghijklmnopqrst',
    scopes: ['text'],
    created_at: '2026-10-28T15:00:00.000Z',
    last_used_at: null,
    last_used_net: null,
    revoked_at: null,
  }
  function panel(list: unknown[], nativeScope: unknown = {}) {
    const server = { down: true, list, asked: 0, wait: Promise.resolve() }
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'DELETE') return new Response(null, { status: 204 })
      server.asked++
      await server.wait
      return server.down ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(server.list)
    })
    render(
      <ClientProvider client={createFakeClient()}>
        <ShareTokensPanel
          http={createHttp(fetchFn as unknown as typeof fetch)}
          currentDeviceId={token.device_id}
          nativeScope={nativeScope}
        />
      </ClientProvider>,
    )
    return server
  }

  it('a list that cannot be read again after a revoke is unknown, not the old one and not empty', async () => {
    const server = panel([token])
    await screen.findByRole('button', { name: 'Retry' })
    server.down = false
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const revoke = await screen.findByRole('button', { name: 'Revoke Example link' })
    server.down = true
    await userEvent.click(revoke)
    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't load your share links.")
    expect(screen.queryByText('Example link')).toBeNull()
    expect(screen.queryByText('No share links yet.')).toBeNull()
  })

  it('the share sheet switch waits for a known list: a second link is never made by guess', async () => {
    panel([], {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: { TalosShare: { setToken: async () => {}, clearToken: async () => {} } },
      },
    })
    await screen.findByRole('button', { name: 'Retry' })
    const sheet = screen.getByRole('switch', { name: /iPhone share sheet/i }) as HTMLButtonElement
    expect(sheet.disabled).toBe(true)
  })
})
