import { newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppViewCard } from '../../src/features/apps/AppViewCard.tsx'
import { CHIP_ARM_MS, HostChip } from '../../src/features/apps/HostChip.tsx'
import type { ChipAnswer } from '../../src/features/apps/host.ts'
import { resetSlots } from '../../src/features/apps/liveSlots.ts'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { getPlatform } from '../../src/lib/platform.ts'
import { makeView, viewReply } from './helpers.ts'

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

    it('a view that never starts says so, and Try again loads a fresh frame', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      mount()
      const first = frames()[0] as HTMLIFrameElement
      act(() => void fireEvent.load(first))
      await act(() => vi.advanceTimersByTimeAsync(10_000))
      fireEvent.click(within(screen.getByTestId('app-failed')).getByRole('button', { name: 'Try again' }))
      expect(frames()[0]).not.toBe(first)
      expect(screen.queryByTestId('app-failed')).toBeNull()
    })

    it('a hostile label or server is text, never markup', () => {
      mount([makeView({ label: '<img src=x onerror=alert(1)>', server: '<b>evil</b>' })])
      expect(document.querySelector('img')).toBeNull()
      expect(document.querySelector('b')).toBeNull()
      expect(screen.getByTestId('app-label').textContent).toBe('<img src=x onerror=alert(1)>')
    })
  })

  describe('the handshake through a real iframe window', () => {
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
            expect(v.inbox.findLast((m) => m.method === 'ui/notifications/host-context-changed')?.params).toMatchObject(
              {
                displayMode: 'inline',
              },
            ),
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
    it('names the app and shows the whole text in a scrolling box', () => {
      const long = 'x'.repeat(500)
      mount('message', long)
      expect(screen.getByRole('dialog').textContent).toContain('Gremlin wants to send:')
      expect(screen.getByTestId('app-message-text').textContent).toBe(long)
    })

    it('a tap before the wait is over sends nothing; after it, one answer', () => {
      const { answers, send } = mount()
      wait(CHIP_ARM_MS - 50)
      tap(send)
      expect(answers).toEqual([])
      wait(60)
      expect(send.getAttribute('data-armed')).toBe('true')
      tap(send)
      expect(answers).toEqual(['allow'])
    })

    it('a press while it was not armed does not send when the release comes after the wait', () => {
      const { answers, send } = mount()
      fireEvent.pointerDown(send)
      wait(CHIP_ARM_MS + 10)
      fireEvent.click(send, { detail: 1 })
      expect(answers).toEqual([])
    })

    it('Enter and Space are held back until armed', () => {
      const { answers, send } = mount()
      for (const key of ['Enter', ' ']) expect(fireEvent.keyDown(send, { key })).toBe(false)
      fireEvent.click(send, { detail: 0 }) // a browser that clicked anyway
      expect(answers).toEqual([])
      wait(CHIP_ARM_MS + 10)
      expect(fireEvent.keyDown(send, { key: 'Enter' })).toBe(true)
      fireEvent.click(send, { detail: 0 })
      expect(answers).toEqual(['allow'])
    })

    it('a visual viewport resize or scroll disarms the button and it waits again', () => {
      const vv = new EventTarget()
      vi.stubGlobal('visualViewport', vv)
      for (const type of ['resize', 'scroll']) {
        const { answers, send } = mount()
        wait(CHIP_ARM_MS + 10)
        expect(send.getAttribute('data-armed')).toBe('true')
        act(() => void vv.dispatchEvent(new Event(type)))
        expect(send.getAttribute('data-armed')).toBe('false')
        tap(send)
        expect(fireEvent.keyDown(send, { key: 'Enter' })).toBe(false)
        expect(answers).toEqual([])
        wait(CHIP_ARM_MS + 10)
        tap(send)
        expect(answers).toEqual(['allow'])
        cleanup()
      }
    })

    it('No, Stop asking and Escape answer at once, armed or not; a tap on the backdrop does nothing', () => {
      const { answers } = mount()
      fireEvent.click(screen.getByTestId('app-message-dismiss'))
      fireEvent.click(screen.getByTestId('app-chip-mute'))
      expect(answers).toEqual(['no', 'mute'])
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      expect(answers).toEqual(['no', 'mute', 'no'])
      fireEvent.pointerDown(document.body)
      expect(answers).toEqual(['no', 'mute', 'no'])
    })
  })
})

// App rows in the timeline (MessageView): the card, the echo row, a broken row, an old peer's rows, and the preview
// that shares the extracted overlay.
describe('timeline', () => {
  beforeEach(() => resetSlots())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  type Msg = Parameters<typeof MessageView>[0]['message']
  const show = (message: Msg, client = createFakeClient()) =>
    render(
      <ClientProvider client={client}>
        <MessageView message={message} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
      </ClientProvider>,
    )
  const base = {
    thread_id: 'general',
    format: 'plain' as const,
    attachments: [],
    via: 'app' as const,
    created_at: '2026-10-28T15:00:00.000Z',
  }

  describe('app rows', () => {
    it('a view row shows the agent caption (markdown) above the card', async () => {
      const view = makeView()
      const m = viewReply(view, { text: 'Here is **your note**.', format: 'markdown' }).message as unknown as Msg
      show(m)
      expect(await screen.findByTestId('app-view')).toBeTruthy()
      expect(document.querySelector('strong')?.textContent).toBe('your note')
      const row = screen.getByTestId('msg-app')
      expect(row.firstElementChild?.textContent).toContain('your note')
    })

    it('the echo row is plain text with the label and the badge; markup stays text', async () => {
      const client = createFakeClient()
      const view = makeView({ label: 'Notes' })
      const row = viewReply(view).message as unknown as Msg
      client.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [...(s.messages.general ?? []), row] },
      }))
      const echo = {
        ...base,
        id: newId('m'),
        author: 'app' as const,
        kind: 'text' as const,
        text: '**hi** <img src=x onerror=alert(1)>',
        app_view_id: view.view_id,
      } as Msg
      show(echo, client)
      const el = await screen.findByTestId('app-echo')
      expect(el.textContent).toContain('↳ Notes sent to Talos:')
      expect(el.textContent).toContain('**hi** <img src=x onerror=alert(1)>')
      expect(el.querySelector('img, strong, a')).toBeNull()
      expect(el.textContent).toContain('Third-party app')
    })
  })

  describe('previews still work on the extracted overlay', () => {
    const att = {
      media_id: newId('md'),
      kind: 'html' as const,
      role: 'attachment' as const,
      mime: 'text/html',
      name: 'report.html',
      size: 4,
      sha256: 'a'.repeat(64),
    }
    const msg = { ...base, id: newId('m'), author: 'agent' as const, kind: 'text' as const } as Msg
    // The page card probes the relay first (HEAD, so an expired page can be asked back from the Mac); here the relay has it.
    beforeEach(() =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 200 })),
      ),
    )

    it('same sandbox, /page, and "Open in new tab" in the overlay (previews keep theirs)', async () => {
      render(
        <ClientProvider client={createFakeClient()}>
          <AttachmentView att={att} message={msg} onOpenImage={() => {}} />
        </ClientProvider>,
      )
      const inline = await screen.findByTitle('report.html')
      expect(inline.getAttribute('sandbox')).toBe('allow-scripts')
      expect(inline.getAttribute('referrerpolicy')).toBe('no-referrer')
      expect(inline.getAttribute('src')).toBe(`/media/${att.media_id}/page?c=2`)
      expect(inline.getAttribute('loading')).toBe('lazy')
      await userEvent.click(screen.getByRole('button', { name: /expand report.html/i }))
      const full = screen.getByTitle('report.html (full screen)')
      expect(full.getAttribute('sandbox')).toBe('allow-scripts')
      expect(full.hasAttribute('allow')).toBe(false)
      const link = screen.getByRole('link', { name: /open in new tab/i })
      expect(link.getAttribute('href')).toBe(`/media/${att.media_id}/page?c=2`)
      expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      expect(document.body.style.overflow).toBe('hidden')
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
      await userEvent.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(document.body.style.overflow).not.toBe('hidden')
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole('button', { name: /expand report.html/i })),
      )
    })
  })
})
