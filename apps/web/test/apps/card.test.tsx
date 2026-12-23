// @vitest-environment jsdom
// AppViewCard in the DOM (jsdom, fake client): the chrome, the frame attributes, the handshake through a real iframe
// window, the live-frame cap, fullscreen without a reload, posters, and every way a card can go away mid-work.
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppViewCard } from '../../src/features/apps/AppViewCard.tsx'
import { resetSlots } from '../../src/features/apps/liveSlots.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { getPlatform } from '../../src/lib/platform.ts'
import { makeView } from './helpers.ts'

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
/** What a tap inside a cross-origin frame looks like to the host page: the window loses focus to the frame. */
async function tapInside(iframe: HTMLIFrameElement) {
  await act(async () => {
    iframe.focus()
    window.dispatchEvent(new Event('blur'))
    await new Promise((r) => setTimeout(r, 5))
  })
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
    expect(screen.getByTestId('app-label').textContent).toBe('Notes')
    expect(screen.getByTestId('app-source').textContent).toBe('probe-notes · show_note')
    expect(screen.getByTestId('app-badge').textContent).toBe('Third-party app')
    const f = frames()
    expect(f).toHaveLength(1)
    const el = f[0] as HTMLIFrameElement
    expect(el.getAttribute('sandbox')).toBe('allow-scripts')
    expect(el.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(el.hasAttribute('allow')).toBe(false)
    expect(el.getAttribute('src')).toBe(`/media/${views[0]?.page.media_id}/app`)
    expect(el.getAttribute('src')).not.toContain('/page')
  })

  it('a hostile label or server is text, never markup', () => {
    mount([makeView({ label: '<img src=x onerror=alert(1)>', server: '<b>evil</b>' })])
    expect(document.querySelector('img')).toBeNull()
    expect(document.querySelector('b')).toBeNull()
    expect(screen.getByTestId('app-label').textContent).toBe('<img src=x onerror=alert(1)>')
  })

  it('a view that never starts shows a failed state with Try again, which reloads a fresh frame', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    mount()
    const first = frames()[0] as HTMLIFrameElement
    act(() => void fireEvent.load(first))
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(screen.getByTestId('app-failed').textContent).toMatch(/didn't start/)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    const next = frames()[0] as HTMLIFrameElement
    expect(next).not.toBe(first)
    expect(next.getAttribute('src')).toMatch(/\?r=1$/)
    expect(screen.queryByTestId('app-failed')).toBeNull()
  })
})

describe('the handshake through a real iframe window', () => {
  it('replies to ui/initialize and sends the input and result only after initialized', async () => {
    mount()
    const v = viewOf(frames()[0] as HTMLIFrameElement)
    v.load()
    v.say(init())
    expect(v.inbox.map((m) => m.id)).toEqual(['i'])
    expect(v.inbox[0]?.result).toMatchObject({ hostInfo: { name: 'talos-app' } })
    v.say(initialized)
    expect(v.inbox.map((m) => m.method).filter(Boolean)).toEqual([
      'ui/notifications/tool-input',
      'ui/notifications/tool-result',
    ])
  })

  it('ignores messages from any other window', async () => {
    mount()
    const v = viewOf(frames()[0] as HTMLIFrameElement)
    v.say(init(), window)
    v.say(init(), null)
    v.say(init(), window.parent)
    expect(v.inbox).toEqual([])
  })
})

describe('requests', () => {
  it('a tools/call becomes a signed app.request; status reads Waiting, then the answer lands', async () => {
    const { client, views } = mount()
    const v = await handshake(frames()[0] as HTMLIFrameElement)
    v.say({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'read_note', arguments: { id: 'n1' } } })
    await waitFor(() => expect(client.sent).toHaveLength(1))
    expect(client.sent[0]).toMatchObject({ type: 'app.request', tool_name: 'read_note', view_id: views[0]?.view_id })
    expect(client.sent[0]?.osig).toBeTruthy()
    expect(screen.getByTestId('app-status').textContent).toBe('Waiting for Talos…')
    const rid = String(client.sent[0]?.request_id)
    act(() =>
      client.emit('app.response', {
        view_id: views[0]?.view_id as string,
        request_id: rid,
        state: 'pending_card',
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T43X',
      }),
    )
    await waitFor(() => expect(screen.getByTestId('app-status').textContent).toBe('Waiting for your approval'))
    act(() =>
      client.emit('app.response', {
        view_id: views[0]?.view_id as string,
        request_id: rid,
        state: 'done',
        result: { content: [{ type: 'text', text: 'ok' }] },
      }),
    )
    await waitFor(() =>
      expect(v.inbox.find((m) => m.id === 5)?.result).toEqual({ content: [{ type: 'text', text: 'ok' }] }),
    )
    expect(screen.queryByTestId('app-status')).toBeNull()
  })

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

  it('open-link shows the whole URL, Cancel opens nothing, Open opens once', async () => {
    const open = vi.spyOn(getPlatform(), 'openExternal').mockReturnValue(true)
    mount()
    const v = await handshake(frames()[0] as HTMLIFrameElement)
    v.say({
      jsonrpc: '2.0',
      id: 1,
      method: 'ui/open-link',
      params: { url: 'https://example.com/a/very/long/path?q=1' },
    })
    const dialog = await screen.findByRole('dialog', { name: /Open a link from Notes\?/ })
    expect(within(dialog).getByTestId('open-link-url').textContent).toBe('https://example.com/a/very/long/path?q=1')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(v.inbox.find((m) => m.id === 1)).toMatchObject({ result: { isError: true } }))
    expect(open).not.toHaveBeenCalled()
    v.say({ jsonrpc: '2.0', id: 2, method: 'ui/open-link', params: { url: 'https://example.com/ok' } })
    const openBtn = await screen.findByRole('button', { name: 'Open' })
    await waitFor(() => expect((openBtn as HTMLButtonElement).disabled).toBe(false))
    await userEvent.click(openBtn)
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.com/ok'))
    expect(open).toHaveBeenCalledTimes(1)
    expect(v.inbox.find((m) => m.id === 2)?.result).toEqual({})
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

describe('fullscreen', () => {
  it('is a CSS state of the same iframe: no reload, a dialog, the bar stays, Escape closes', async () => {
    mount()
    const el = frames()[0] as HTMLIFrameElement
    const marker = Symbol('same iframe')
    ;(el as unknown as Record<symbol, unknown>)[marker] = true
    const win = el.contentWindow
    const before = document.body.style.overflow
    await userEvent.click(screen.getByRole('button', { name: /expand notes/i }))
    const dialog = screen.getByRole('dialog', { name: /Notes/ })
    expect(dialog.className).toContain('fixed')
    expect(frames()).toHaveLength(1)
    expect(frames()[0]).toBe(el)
    expect(frames()[0]?.contentWindow).toBe(win)
    expect((frames()[0] as unknown as Record<symbol, unknown>)[marker]).toBe(true)
    expect(screen.getByTestId('app-badge')).toBeTruthy()
    expect(document.body.style.overflow).toBe('hidden')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /close notes full screen/i }))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(frames()[0]).toBe(el)
    expect(document.body.style.overflow).toBe(before)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /expand notes/i }))
  })

  // time budgets scale with TALOS_TEST_TIME_FACTOR: this timed out just past 5 s under a loaded full run
  it(
    'a view-requested fullscreen waits for the chip: a self-focus makes a gesture but not a yes; [Allow] reports the new dimensions',
    async () => {
      mount()
      const v = await handshake(frames()[0] as HTMLIFrameElement)
      // the view focuses itself while the browser's activation is live: the old gesture path would have said yes
      Object.defineProperty(navigator, 'userActivation', { value: { isActive: true }, configurable: true })
      await tapInside(frames()[0] as HTMLIFrameElement)
      v.say({ jsonrpc: '2.0', id: 2, method: 'ui/request-display-mode', params: { mode: 'fullscreen' } })
      const chip = await screen.findByTestId('app-fullscreen-chip')
      expect(chip.textContent).toContain('Notes wants to go full screen')
      expect(screen.getByTestId('app-view').getAttribute('data-mode')).toBe('inline') // the sheet is a dialog; the card is not fullscreen
      expect(v.inbox.find((m) => m.id === 2)).toBeUndefined()
      const allow = screen.getByTestId('app-fullscreen-allow')
      await waitFor(() => expect(allow.getAttribute('data-armed')).toBe('true'), { timeout: t(3000) })
      await userEvent.click(allow)
      await waitFor(() => expect(v.inbox.find((m) => m.id === 2)).toBeTruthy(), { timeout: t(3000) })
      expect(v.inbox.find((m) => m.id === 2)?.result).toEqual({ mode: 'fullscreen' })
      expect(screen.queryByTestId('app-fullscreen-chip')).toBeNull()
      await waitFor(
        () =>
          expect(
            v.inbox.some(
              (m) =>
                m.method === 'ui/notifications/host-context-changed' &&
                (m.params as { displayMode?: string }).displayMode === 'fullscreen',
            ),
          ).toBe(true),
        { timeout: t(3000) },
      )
      const ctx = v.inbox.findLast((m) => m.method === 'ui/notifications/host-context-changed')
      expect(ctx?.params).toMatchObject({ containerDimensions: { height: expect.any(Number) } })
      expect(screen.getByRole('dialog')).toBeTruthy()
      await userEvent.keyboard('{Escape}')
      await waitFor(
        () =>
          expect(v.inbox.findLast((m) => m.method === 'ui/notifications/host-context-changed')?.params).toMatchObject({
            displayMode: 'inline',
          }),
        { timeout: t(3000) },
      )
      // @ts-expect-error cleanup of the stub
      delete navigator.userActivation
    },
    t(15000),
  )
})

describe('posters and navigation', () => {
  it.each([
    ['superseded', 'Replaced by a newer view'],
    ['closed', 'Closed: too many requests'],
    ['revoked', 'Removed from your approved apps'],
  ] as const)('app.update %s -> a poster, live, without a reload', async (state, text) => {
    const { client, views } = mount()
    const v = await handshake(frames()[0] as HTMLIFrameElement)
    act(() => client.emit('app.update', { view_id: views[0]?.view_id as string, thread_id: 'general', state }))
    await waitFor(() => expect(screen.getByTestId('app-poster').textContent).toContain(text))
    expect(frames()).toHaveLength(0)
    expect(v.inbox.some((m) => m.method === 'ui/resource-teardown')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Load app' })).toBeNull()
  })

  it('a second load tears the view down with a plain notice', async () => {
    mount()
    const v = await handshake(frames()[0] as HTMLIFrameElement)
    act(() => void fireEvent.load(frames()[0] as HTMLIFrameElement))
    await waitFor(() => expect(screen.getByTestId('app-poster').textContent).toContain('tried to leave its frame'))
    expect(frames()).toHaveLength(0)
    expect(v.inbox.length).toBeGreaterThan(0)
  })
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
