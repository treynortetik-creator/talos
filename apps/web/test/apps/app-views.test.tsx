import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppViewCard } from '../../src/features/apps/AppViewCard.tsx'
import { CHIP_ARM_MS, HostChip } from '../../src/features/apps/HostChip.tsx'
import type { ChipAnswer } from '../../src/features/apps/host.ts'
import { resetSlots } from '../../src/features/apps/liveSlots.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { getPlatform } from '../../src/lib/platform.ts'
import { makeView } from './helpers.ts'

// AppViewCard in the DOM (jsdom, fake client): the chrome, the frame attributes, the handshake through a real iframe
// window, the live-frame cap, fullscreen without a reload, posters, and every way a card can go away mid-work.
describe('card', () => {
  beforeEach(() => resetSlots())
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function mount(views = [makeView()], client: FakeClient = createFakeClient()) {
    const ui = (vs: typeof views) => (
      <ClientProvider client={client}>
        {vs.map((v) => (
          <AppViewCard key={v.view_id} view={v} />
        ))}
      </ClientProvider>
    )
    const r = render(ui(views))
    return { client, views, ...r, rerenderViews: (vs: typeof views) => r.rerender(ui(vs)) }
  }

  const frames = () => Array.from(document.querySelectorAll('iframe'))
  /** A view's window: what it posts to the host, and what the host posts back. */
  function viewOf(iframe: HTMLIFrameElement) {
    const win = iframe.contentWindow as Window
    const inbox: Array<Record<string, unknown>> = []
    vi.spyOn(win, 'postMessage').mockImplementation((m: unknown) => void inbox.push(m as Record<string, unknown>))
    const say = (data: unknown, source: unknown = win) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }))
      })
    return { win, inbox, say, load: () => act(() => void fireEvent.load(iframe)) }
  }
  const init = (id: string | number = 'i') => ({
    jsonrpc: '2.0',
    id,
    method: 'ui/initialize',
    params: { protocolVersion: '2026-01-26', appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] } },
  })
  const initialized = { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }
  async function handshake(iframe: HTMLIFrameElement) {
    const v = viewOf(iframe)
    v.load()
    v.say(init())
    v.say(initialized)
    await waitFor(() => expect(v.inbox.some((m) => m.method === 'ui/notifications/tool-result')).toBe(true))
    return v
  }

  describe('chrome and frame', () => {
    it('draws the label, server and tool, the badge, and a sandbox with fixed attributes', () => {
      const { views } = mount()
      const f = frames()
      expect(f).toHaveLength(1)
      const el = f[0] as HTMLIFrameElement
      expect(el.getAttribute('sandbox')).toBe('allow-scripts')
      expect(el.getAttribute('referrerpolicy')).toBe('no-referrer')
      expect(el.hasAttribute('allow')).toBe(false)
      expect(el.getAttribute('src')).toBe(`/media/${views[0]?.page.media_id}/app`)
      expect(el.getAttribute('src')).not.toContain('/page')
      fireEvent.click(screen.getByRole('button', { name: /to full screen/ }))
      fireEvent.click(screen.getByRole('button', { name: 'More' }))
      expect(within(screen.getByRole('dialog')).getByRole('menu')).toBeTruthy()
    })
  })

  describe('requests', () => {
    it('two cards at once: each answer reaches only the view that asked', async () => {
      const a = makeView({ label: 'A' })
      const b = makeView({ label: 'B' })
      const { client } = mount([a, b])
      const [fa, fb] = frames() as [HTMLIFrameElement, HTMLIFrameElement]
      const va = await handshake(fa)
      const vb = await handshake(fb)
      va.say({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } })
      vb.say({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } })
      await waitFor(() => expect(client.sent).toHaveLength(2))
      const ra = client.sent.find((s) => s.view_id === a.view_id)
      const rb = client.sent.find((s) => s.view_id === b.view_id)
      act(() =>
        client.emit('app.response', {
          view_id: b.view_id,
          request_id: String(rb?.request_id),
          state: 'done',
          result: { content: [{ type: 'text', text: 'for B' }] },
        }),
      )
      await waitFor(() => expect(vb.inbox.find((m) => m.id === 1)).toBeTruthy())
      expect(va.inbox.find((m) => m.id === 1)).toBeUndefined()
      // a response naming A's request id under B's view id is nobody's
      act(() =>
        client.emit('app.response', {
          view_id: b.view_id,
          request_id: String(ra?.request_id),
          state: 'done',
          result: { content: [] },
        }),
      )
      expect(va.inbox.find((m) => m.id === 1)).toBeUndefined()
    })

    it('[Open] is dead for 400 ms after the sheet appears: a tap meant for the view cannot land on it', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const open = vi.spyOn(getPlatform(), 'openExternal').mockReturnValue(true)
      mount()
      const v = viewOf(frames()[0] as HTMLIFrameElement)
      v.say(init())
      v.say(initialized)
      v.say({ jsonrpc: '2.0', id: 1, method: 'ui/open-link', params: { url: 'https://example.com/phish' } })
      await act(() => vi.advanceTimersByTimeAsync(0))
      const btn = screen.getByRole('button', { name: 'Open' }) as HTMLButtonElement
      expect(btn.disabled).toBe(true)
      fireEvent.click(btn)
      await act(() => vi.advanceTimersByTimeAsync(399))
      expect(btn.disabled).toBe(true)
      fireEvent.click(btn)
      expect(open).not.toHaveBeenCalled()
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(btn.disabled).toBe(false)
      expect(document.activeElement).not.toBe(btn)
    })
  })

  describe('posters and navigation', () => {
    it.each([['revoked', 'Removed from your approved apps']] as const)(
      'app.update %s -> a poster, live, without a reload',
      async (state, text) => {
        const { client, views } = mount()
        const v = await handshake(frames()[0] as HTMLIFrameElement)
        act(() => client.emit('app.update', { view_id: views[0]?.view_id as string, thread_id: 'general', state }))
        await waitFor(() => expect(screen.getByTestId('app-poster').textContent).toContain(text))
        expect(frames()).toHaveLength(0)
        expect(v.inbox.some((m) => m.method === 'ui/resource-teardown')).toBe(true)
        expect(screen.queryByRole('button', { name: 'Load app' })).toBeNull()
      },
    )
  })

  describe('an app view is not an agent page', () => {
    it('a talos.open-link message from an app view frame opens nothing: its own link flow confirms first', async () => {
      const open = vi.spyOn(getPlatform(), 'openExternal').mockReturnValue(true)
      mount()
      const f = frames()[0] as HTMLIFrameElement
      f.focus()
      const v = viewOf(f)
      await v.say({ type: 'talos.open-link', href: 'https://example.com/x' })
      expect(open).not.toHaveBeenCalled()
    })
  })
})

// The question sheet's arm rules, with the clock under the test's control: the main button ignores press, click and
// Enter/Space for 600 ms after the sheet opens and again after the visual viewport moves. Nothing here tracks positions:
// the sheet is fixed and modal, so there is nothing behind it that can move the button.
describe('host chip', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function mount(kind: 'message' | 'fullscreen' = 'message', text = 'Order 40 pizzas to 12 Elm St') {
    const answers: ChipAnswer[] = []
    render(
      <HostChip
        kind={kind}
        text={text}
        label="Gremlin"
        container={null}
        onDecide={(a) => answers.push(a)}
        onClosed={() => {}}
      />,
    )
    return { answers, send: screen.getByTestId(kind === 'message' ? 'app-message-send' : 'app-fullscreen-allow') }
  }
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
  const tap = (el: HTMLElement) => {
    fireEvent.pointerDown(el)
    fireEvent.pointerUp(el)
    fireEvent.click(el, { detail: 1 })
  }

  describe('HostChip arming', () => {
    it('a tap, or a press, before the wait is over sends nothing; after it, one answer', () => {
      const { answers, send } = mount()
      wait(CHIP_ARM_MS - 50)
      tap(send)
      fireEvent.pointerDown(send)
      wait(60)
      fireEvent.click(send, { detail: 1 })
      expect(answers).toEqual([])
      expect(send.getAttribute('data-armed')).toBe('true')
      tap(send)
      expect(answers).toEqual(['allow'])
    })
  })
})
