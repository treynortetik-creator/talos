import { App, PostMessageTransport } from '@modelcontextprotocol/ext-apps'
import { AppRequestFrame, RPC_ERR, verifyOwnerFrame } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChipAnswer } from '../../src/features/apps/host.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { makeHost } from './helpers.ts'

// AP3 host protocol (M2.2, M2.3, M4.6, M6.4). The view is hostile: every test here is something it could send.
describe('host', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }))
  afterEach(() => vi.useRealTimers())

  describe('who may talk', () => {
    it('ignores a window that is not the frame, before and after the handshake', async () => {
      const t = makeHost()
      const other = { postMessage: vi.fn() }
      t.say(t.req(1, 'ui/initialize', {}), other)
      expect(t.posted).toEqual([])
      await t.start()
      t.say(t.req(2, 'ping'), other)
      t.say(t.req(3, 'tools/call', { name: 'x' }), window)
      t.say(t.req(4, 'tools/call', { name: 'x' }), null)
      await t.flush()
      expect(t.replies(2)).toEqual([])
      expect(t.sent).toEqual([])
    })

    it('sends nothing before the view says initialized, then tool-input and tool-result once, in that order', async () => {
      const t = makeHost()
      t.say(t.req('i', 'ui/initialize', { protocolVersion: '2026-01-26' }))
      expect(t.posted.map((m) => m.id ?? m.method)).toEqual(['i'])
      t.host.sendContext({ theme: 'dark' })
      await t.flush()
      expect(t.posted).toHaveLength(1)
      t.say(t.note('ui/notifications/initialized', {}))
      t.say(t.note('ui/notifications/initialized', {}))
      await t.flush()
      expect(t.methods()).toEqual([
        'ui/notifications/host-context-changed',
        'ui/notifications/tool-input',
        'ui/notifications/tool-result',
      ])
      const input = t.posted.find((m) => m.method === 'ui/notifications/tool-input')
      expect(input?.params).toEqual({ arguments: t.view.tool_input })
      expect(t.posted.find((m) => m.method === 'ui/notifications/tool-result')?.params).toEqual(t.view.tool_result)
    })

    it('answers a request before ui/initialize with -32002 and a notification with nothing', async () => {
      const t = makeHost()
      t.say(t.req(1, 'tools/call', { name: 'x' }))
      t.say(t.req(2, 'ping'))
      t.say(t.note('notifications/message', { data: 'hi' }))
      expect(t.replies(1)[0]?.error).toMatchObject({ code: RPC_ERR.NOT_INITIALIZED })
      expect(t.replies(2)[0]?.error).toMatchObject({ code: RPC_ERR.NOT_INITIALIZED })
      expect(t.host.log).toEqual([])
      expect(t.sent).toEqual([])
    })

    it('drops a message over 256 KiB without reading it', async () => {
      const t = makeHost()
      await t.start()
      const before = t.posted.length
      t.say(t.req(1, 'ui/message', { content: { type: 'text', text: 'x'.repeat(300_000) } }))
      expect(t.posted.length).toBe(before)
      expect(t.sent).toEqual([])
    })
  })

  describe('tools/call', () => {
    it('sends a signed app.request that verifies on raw JSON, with the raw tool name and the gesture', async () => {
      const client = createFakeClient()
      const t = makeHost({ sendRequest: (f) => client.sendAppRequest?.(f) as Promise<void>, claimGesture: () => true })
      await t.start()
      t.say(t.req(7, 'tools/call', { name: 'read_note', arguments: { id: 'n1' } }))
      await vi.waitFor(() => expect(client.sent).toHaveLength(1))
      const raw = client.sent[0] as Record<string, unknown>
      expect(await verifyOwnerFrame(raw, await client.publicJwk())).toBe(true)
      expect(AppRequestFrame.safeParse(raw).success).toBe(true)
      expect(raw).toMatchObject({
        type: 'app.request',
        method: 'tools/call',
        tool_name: 'read_note',
        arguments: { id: 'n1' },
        user_gesture: true,
        view_id: t.view.view_id,
        thread_id: t.view.thread_id,
      })
      expect(String(raw.request_id)).toMatch(/^ar_[0-9A-HJKMNP-TV-Z]{26}$/)
      // tampering with any field breaks the signature (second caller: the signature is the only identity)
      expect(await verifyOwnerFrame({ ...raw, tool_name: 'delete_note' }, await client.publicJwk())).toBe(false)
    })

    it('user_gesture is false without activation, and true is never assumed', async () => {
      const t = makeHost()
      await t.start()
      t.say(t.req(1, 'tools/call', { name: 'a' }))
      expect(t.sent[0]?.user_gesture).toBe(false)
    })

    it('done -> result (an isError result is still a result); the matching id only', async () => {
      const t = makeHost()
      await t.start()
      t.say(t.req(1, 'tools/call', { name: 'a' }))
      t.say(t.req(2, 'tools/call', { name: 'b' }))
      const [a, b] = t.sent
      // answered out of order, and one stray response for another view
      t.host.handleResponse({
        view_id: 'av_01JBF3V7Q8K2M4N6P8R0S2T43Z',
        request_id: String(a?.request_id),
        state: 'done',
        result: { content: [] },
      })
      expect(t.replies(1)).toEqual([])
      t.host.handleResponse({
        view_id: t.view.view_id,
        request_id: String(b?.request_id),
        state: 'done',
        result: { content: [{ type: 'text', text: 'B' }], isError: true },
      })
      t.host.handleResponse({
        view_id: t.view.view_id,
        request_id: String(a?.request_id),
        state: 'done',
        result: { content: [{ type: 'text', text: 'A' }] },
      })
      expect(t.replies(2)[0]?.result).toEqual({ content: [{ type: 'text', text: 'B' }], isError: true })
      expect(t.replies(1)[0]?.result).toEqual({ content: [{ type: 'text', text: 'A' }] })
      // a second answer for the same request changes nothing
      t.host.handleResponse({
        view_id: t.view.view_id,
        request_id: String(a?.request_id),
        state: 'done',
        result: { content: [] },
      })
      expect(t.replies(1)).toHaveLength(1)
    })

    it('pending_card keeps waiting and says so; done clears it', async () => {
      const onChange = vi.fn()
      const t = makeHost({ onChange })
      await t.start()
      t.say(t.req(1, 'tools/call', { name: 'a' }))
      expect(t.host.status).toBe('agent')
      const rid = String(t.sent[0]?.request_id)
      t.host.handleResponse({ view_id: t.view.view_id, request_id: rid, state: 'pending_card' })
      expect(t.host.status).toBe('approval')
      expect(t.replies(1)).toEqual([])
      t.host.handleResponse({ view_id: t.view.view_id, request_id: rid, state: 'done', result: { content: [] } })
      expect(t.host.status).toBe('idle')
    })

    it('a request the relay refuses (offline, not pinned, bad frame) fails once with a Talos code', async () => {
      const err = Object.assign(new Error('x'), { code: 'mac_offline' })
      const t = makeHost({ sendRequest: () => Promise.reject(err) })
      await t.start()
      t.say(t.req(1, 'tools/call', { name: 'a' }))
      await t.flush()
      expect(t.replies(1)).toHaveLength(1)
      expect(t.replies(1)[0]?.error).toMatchObject({ data: { talos: 'mac_offline' } })
      const odd = makeHost({
        sendRequest: () =>
          Promise.reject(Object.assign(new Error('secret detail from the server'), { code: 'bad_frame' })),
      })
      await odd.start()
      odd.say(odd.req(1, 'tools/call', { name: 'a' }))
      await odd.flush()
      const e = odd.replies(1)[0]?.error as { message: string; data: { talos: string } }
      expect(e.data.talos).toBe('tool_failed')
      expect(e.message).not.toMatch(/secret/)
    })

    it('the 31st call in a minute is refused locally and never sent; the window reopens', async () => {
      const t = makeHost()
      await t.start()
      for (let i = 1; i <= 31; i++) t.say(t.req(i, 'tools/call', { name: 'a' }))
      expect(t.sent).toHaveLength(30)
      expect(t.replies(31)[0]?.error).toMatchObject({ data: { talos: 'rate_limited' } })
      t.state.mono += 60_001
      t.say(t.req(32, 'tools/call', { name: 'a' }))
      expect(t.sent).toHaveLength(31)
    })

    it('after calls_until the view cannot call; the wall clock decides, at the boundary', async () => {
      const t = makeHost()
      await t.start()
      t.state.wall = Date.parse(t.view.calls_until)
      t.say(t.req(1, 'tools/call', { name: 'a' }))
      expect(t.sent).toHaveLength(1)
      t.state.wall += 1
      t.say(t.req(2, 'tools/call', { name: 'a' }))
      expect(t.replies(2)[0]?.error).toMatchObject({ data: { talos: 'view_closed' } })
      expect(t.sent).toHaveLength(1)
    })

    it('a result in media is fetched, parsed and returned; a failed fetch is a tool_failed', async () => {
      const t = makeHost({ fetchResult: async () => ({ content: [{ type: 'text', text: 'BIG' }] }) })
      await t.start()
      t.say(t.req(1, 'tools/call', { name: 'a' }))
      t.host.handleResponse({
        view_id: t.view.view_id,
        request_id: String(t.sent[0]?.request_id),
        state: 'done',
        result_media: { media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T43T' },
      })
      await t.flush()
      expect(t.replies(1)[0]?.result).toEqual({ content: [{ type: 'text', text: 'BIG' }] })
      const bad = makeHost({
        fetchResult: async () => {
          throw new Error('410')
        },
      })
      await bad.start()
      bad.say(bad.req(1, 'tools/call', { name: 'a' }))
      bad.host.handleResponse({
        view_id: bad.view.view_id,
        request_id: String(bad.sent[0]?.request_id),
        state: 'done',
        result_media: { media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T43T' },
      })
      await bad.flush()
      expect(bad.replies(1)[0]?.error).toMatchObject({ data: { talos: 'tool_failed' } })
    })
  })

  describe('ui/message', () => {
    it('accepts one block or an array, joins text with a newline, signs it', async () => {
      const t = makeHost()
      await t.start()
      t.say(t.req(1, 'ui/message', { role: 'user', content: { type: 'text', text: 'one' } }))
      await t.flush()
      t.say(
        t.req(2, 'ui/message', {
          role: 'user',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
        }),
      )
      await t.flush()
      expect(t.sent.map((s) => s.text)).toEqual(['one', 'a\nb'])
      expect(t.sent[0]).toMatchObject({ type: 'app.request', method: 'ui/message', view_id: t.view.view_id })
      t.host.handleResponse({ view_id: t.view.view_id, request_id: String(t.sent[0]?.request_id), state: 'done' })
      expect(t.replies(1)[0]?.result).toEqual({})
    })

    it('the 7th message in a minute is refused', async () => {
      const t = makeHost()
      await t.start()
      for (let i = 1; i <= 7; i++) {
        t.say(t.req(i, 'ui/message', { content: { type: 'text', text: 'x' } }))
        await t.flush()
      }
      expect(t.sent).toHaveLength(6)
      expect(t.replies(7)[0]).toMatchObject({ result: { isError: true } })
    })

    it('waits for the owner: nothing is sent until [Send], then it carries owner_confirmed', async () => {
      const decide: Array<(v: ChipAnswer) => void> = []
      const asked: string[] = []
      const t = makeHost({
        confirmMessage: (text) =>
          new Promise<ChipAnswer>((r) => {
            asked.push(text)
            decide.push(r)
          }),
      })
      t.state.gesture = true // a faked tap changes nothing: the chip decides
      await t.start()
      t.say(t.req(1, 'ui/message', { content: { type: 'text', text: 'Order 40 pizzas to 12 Elm St' } }))
      await t.flush()
      expect(asked).toEqual(['Order 40 pizzas to 12 Elm St'])
      expect(t.sent).toEqual([])
      decide[0]?.('allow')
      await t.flush()
      expect(t.sent).toHaveLength(1)
      expect(t.sent[0]).toMatchObject({ method: 'ui/message', owner_confirmed: true, user_gesture: true })
    })

    it('[Dismiss] (or a chip that throws) is {isError:true} and nothing is sent', async () => {
      const t = makeHost({ confirmMessage: async () => 'no' })
      await t.start()
      t.say(t.req(1, 'ui/message', { content: { type: 'text', text: 'x' } }))
      await t.flush()
      expect(t.replies(1)[0]).toMatchObject({ result: { isError: true } })
      const u = makeHost({ confirmMessage: () => Promise.reject(new Error('gone')) })
      await u.start()
      u.say(u.req(1, 'ui/message', { content: { type: 'text', text: 'x' } }))
      await u.flush()
      expect(u.replies(1)[0]).toMatchObject({ result: { isError: true } })
      expect(t.sent.concat(u.sent)).toEqual([])
    })

    it('one chip per view: a second message while one waits is {isError:true} at once, and only the first is sent', async () => {
      const decide: Array<(v: ChipAnswer) => void> = []
      const t = makeHost({ confirmMessage: () => new Promise<ChipAnswer>((r) => decide.push(r)) })
      await t.start()
      for (const id of [1, 2, 3]) t.say(t.req(id, 'ui/message', { content: { type: 'text', text: `m${id}` } }))
      await t.flush()
      expect(decide).toHaveLength(1)
      expect(t.replies(2)[0]).toMatchObject({ result: { isError: true } })
      expect(t.replies(3)[0]).toMatchObject({ result: { isError: true } })
      expect(t.replies(1)).toEqual([])
      decide[0]?.('allow')
      await t.flush()
      expect(t.sent.map((s) => s.text)).toEqual(['m1'])
    })

    it('a view that closes while the chip is up sends nothing', async () => {
      const decide: Array<(v: ChipAnswer) => void> = []
      const t = makeHost({ confirmMessage: () => new Promise<ChipAnswer>((r) => decide.push(r)) })
      await t.start()
      t.say(t.req(1, 'ui/message', { content: { type: 'text', text: 'x' } }))
      await t.flush()
      t.host.dispose('disposed')
      decide[0]?.('allow')
      await t.flush()
      expect(t.sent).toEqual([])
    })

    it('the bridge refusing with needs_confirm is {isError:true}', async () => {
      const t = makeHost({
        sendRequest: () => Promise.reject(Object.assign(new Error('x'), { code: 'needs_confirm' })),
      })
      await t.start()
      t.say(t.req(1, 'ui/message', { content: { type: 'text', text: 'x' } }))
      await t.flush()
      expect(t.replies(1)[0]).toMatchObject({ result: { isError: true } })
    })

    it('needs_confirm on a tool call reaches the view as its own code with the Talos wording, not tool_failed', async () => {
      const t = makeHost({
        sendRequest: () => Promise.reject(Object.assign(new Error('x'), { code: 'needs_confirm' })),
      })
      await t.start()
      t.say(t.req(1, 'tools/call', { name: 'send_it', arguments: {} }))
      await t.flush()
      expect(t.replies(1)[0]?.error).toMatchObject({
        message: 'Tap Send on the card.',
        data: { talos: 'needs_confirm' },
      })
    })
  })

  describe('ui/open-link', () => {
    it('asks first; only [Open] opens, and only an https URL gets that far', async () => {
      const t = makeHost()
      await t.start()
      t.say(t.req(1, 'ui/open-link', { url: 'https://example.com/a?b=1' }))
      t.say(t.req(2, 'ui/open-link', { url: 'javascript:alert(1)' }))
      t.say(t.req(3, 'ui/open-link', { url: 'data:text/html,hi' }))
      t.say(t.req(4, 'ui/open-link', { url: ' https://example.com' }))
      expect(t.state.links).toEqual([])
      expect(t.confirms).toHaveLength(1)
      for (const id of [2, 3, 4]) expect(t.replies(id)[0]?.error).toMatchObject({ code: RPC_ERR.INVALID_PARAMS })
      t.confirms[0]?.(true)
      await t.flush()
      expect(t.state.links).toEqual(['https://example.com/a?b=1'])
      expect(t.replies(1)[0]?.result).toEqual({})
    })

    it('Cancel opens nothing; a second link while the sheet is up is refused', async () => {
      const t = makeHost()
      await t.start()
      t.say(t.req(1, 'ui/open-link', { url: 'https://example.com/1' }))
      t.say(t.req(2, 'ui/open-link', { url: 'https://example.com/2' }))
      expect(t.replies(2)[0]).toMatchObject({ result: { isError: true } })
      t.confirms[0]?.(false)
      await t.flush()
      expect(t.state.links).toEqual([])
      expect(t.replies(1)[0]).toMatchObject({ result: { isError: true } })
    })
  })

  describe('display mode and size', () => {
    it('fullscreen needs the view to have declared it AND a tap on the chip; a gesture alone is nothing; pip never', async () => {
      const asked: number[] = []
      const chip = () => {
        asked.push(1)
        return Promise.resolve<ChipAnswer>('no')
      }
      const noDecl = makeHost({ confirmFullscreen: chip })
      await noDecl.start(['inline'])
      noDecl.state.gesture = true
      noDecl.say(noDecl.req(1, 'ui/request-display-mode', { mode: 'fullscreen' }))
      await noDecl.flush()
      expect(noDecl.replies(1)[0]?.result).toEqual({ mode: 'inline' })

      const gestureOnly = makeHost({ confirmFullscreen: () => new Promise<ChipAnswer>(() => {}) })
      await gestureOnly.start()
      gestureOnly.state.gesture = true // a self-focus makes this true; it must not be enough
      gestureOnly.say(gestureOnly.req(1, 'ui/request-display-mode', { mode: 'fullscreen' }))
      await gestureOnly.flush()
      expect(gestureOnly.state.mode).toBe('inline')
      expect(gestureOnly.replies(1)).toEqual([]) // waiting on the chip, not granted

      const declined = makeHost({ confirmFullscreen: chip })
      await declined.start()
      declined.say(declined.req(1, 'ui/request-display-mode', { mode: 'fullscreen' }))
      await declined.flush()
      expect(declined.replies(1)[0]?.result).toEqual({ mode: 'inline' })
      expect(declined.state.mode).toBe('inline')

      const pip = makeHost({ confirmFullscreen: chip })
      await pip.start()
      pip.state.gesture = true
      pip.say(pip.req(1, 'ui/request-display-mode', { mode: 'pip' }))
      await pip.flush()
      expect(pip.replies(1)[0]?.result).toEqual({ mode: 'inline' })
      expect(asked).toHaveLength(1) // only `declined` ever showed a chip
    })

    it('a fullscreen chip and a message chip never stack: the second ask is refused at once', async () => {
      const decide: Array<(v: ChipAnswer) => void> = []
      const t = makeHost({ confirmFullscreen: () => new Promise<ChipAnswer>((r) => decide.push(r)) })
      await t.start()
      t.say(t.req(1, 'ui/request-display-mode', { mode: 'fullscreen' }))
      t.say(t.req(2, 'ui/message', { content: { type: 'text', text: 'x' } }))
      t.say(t.req(3, 'ui/request-display-mode', { mode: 'fullscreen' }))
      await t.flush()
      expect(decide).toHaveLength(1)
      expect(t.replies(2)[0]).toMatchObject({ result: { isError: true } })
      expect(t.replies(3)[0]?.result).toEqual({ mode: 'inline' })
    })

    it('[Stop asking] mutes message and fullscreen chips for this host; the asks fail at once and show nothing', async () => {
      let chips = 0
      const t = makeHost({
        confirmMessage: async () => {
          chips++
          return 'mute'
        },
        confirmFullscreen: async () => {
          chips++
          return 'allow'
        },
      })
      await t.start()
      t.say(t.req(1, 'ui/message', { content: { type: 'text', text: 'x' } }))
      await t.flush()
      expect(t.replies(1)[0]).toMatchObject({ result: { isError: true } })
      t.say(t.req(2, 'ui/message', { content: { type: 'text', text: 'y' } }))
      t.say(t.req(3, 'ui/request-display-mode', { mode: 'fullscreen' }))
      await t.flush()
      expect(t.replies(2)[0]).toMatchObject({ result: { isError: true } })
      expect(t.replies(3)[0]?.result).toEqual({ mode: 'inline' })
      expect(t.state.mode).toBe('inline')
      expect(chips).toBe(1)
      expect(t.sent).toEqual([])
      // closed and reopened = a new host: asking works again
      const again = makeHost({ confirmMessage: async () => 'allow' })
      await again.start()
      again.say(again.req(1, 'ui/message', { content: { type: 'text', text: 'z' } }))
      await again.flush()
      expect(again.sent.map((s) => s.text)).toEqual(['z'])
    })
  })

  describe('log, navigation and teardown', () => {
    it('a second frame load tears the view down: no more messages, no more requests', async () => {
      const onChange = vi.fn()
      const t = makeHost({ onChange })
      t.host.onFrameLoad()
      await t.start()
      t.say(t.req(1, 'tools/call', { name: 'a' }))
      t.host.onFrameLoad()
      expect(t.host.phase).toBe('closed')
      expect(t.host.closedReason).toBe('navigated')
      t.say(t.req(2, 'tools/call', { name: 'a' }))
      t.host.handleResponse({
        view_id: t.view.view_id,
        request_id: String(t.sent[0]?.request_id),
        state: 'done',
        result: { content: [] },
      })
      expect(t.sent).toHaveLength(1)
      expect(t.replies(1)).toEqual([])
      vi.advanceTimersByTime(14 * 60_000)
      expect(t.replies(1)).toEqual([])
    })
  })
})

// The REAL view library (ext-apps App + PostMessageTransport, a test-only devDependency, nothing from it ships) talking
// to our host. If the host's handshake or any reply were off by a key, this App would reject it.
describe('sdk peer', () => {
  describe('the real SDK App against the host', () => {
    async function connect(over: Parameters<typeof makeHost>[0] = {}) {
      const t = makeHost(over)
      // The view's "parent": messages the App sends reach the host with the frame's window as source; what the host
      // posts comes back to the App as a message event whose source is `window` (the transport's expected source).
      const parent = { postMessage: (msg: unknown) => t.host.handleMessage(t.win, msg) } as unknown as Window
      t.win.postMessage.mockImplementation((msg: unknown) => {
        t.posted.push(msg as Record<string, unknown>)
        queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', { data: msg, source: window })))
      })
      const app = new App(
        { name: 'probe', version: '1' },
        { availableDisplayModes: ['inline', 'fullscreen'] },
        { autoResize: false },
      )
      const input = vi.fn()
      const result = vi.fn()
      const ctx = vi.fn()
      app.ontoolinput = input
      app.ontoolresult = result
      app.onhostcontextchanged = ctx
      await app.connect(new PostMessageTransport(parent, window))
      return { t, app, input, result, ctx }
    }

    it('handshakes, then delivers tool-input and tool-result once', async () => {
      const { t, app, input, result } = await connect()
      expect(app.getHostContext()?.theme).toBe('light')
      expect(app.getHostCapabilities()?.serverTools).toBeDefined()
      await vi.waitFor(() => expect(result).toHaveBeenCalledTimes(1))
      expect(input).toHaveBeenCalledWith({ arguments: t.view.tool_input })
      expect(result.mock.calls[0]?.[0]).toMatchObject({ content: t.view.tool_result?.content })
      expect(input).toHaveBeenCalledTimes(1)
      await app.close()
    })

    it('callServerTool: a signed-shape app.request out, the Mac answer back as the SDK result', async () => {
      const { t, app } = await connect()
      const call = app.callServerTool({ name: 'read_note', arguments: { id: 'n1' } })
      await vi.waitFor(() => expect(t.sent).toHaveLength(1))
      expect(t.sent[0]).toMatchObject({ method: 'tools/call', tool_name: 'read_note', arguments: { id: 'n1' } })
      t.host.handleResponse({
        view_id: t.view.view_id,
        request_id: String(t.sent[0]?.request_id),
        state: 'done',
        result: { content: [{ type: 'text', text: 'Buy milk' }] },
      })
      expect(await call).toMatchObject({ content: [{ type: 'text', text: 'Buy milk' }] })
      await app.close()
    })

    it('openLink waits for the owner; display mode and host-context-changed reach the App', async () => {
      const { t, app, ctx } = await connect()
      const link = app.openLink({ url: 'https://docs.example.com/x' })
      await vi.waitFor(() => expect(t.confirms).toHaveLength(1))
      t.confirms[0]?.(true)
      await expect(link).resolves.toBeTruthy()
      expect(t.state.links).toEqual(['https://docs.example.com/x'])

      const mode = await app.requestDisplayMode({ mode: 'fullscreen' })
      expect(mode.mode).toBe('fullscreen')
      await vi.waitFor(() => expect(ctx).toHaveBeenCalled())
      expect(ctx.mock.calls.at(-1)?.[0]).toMatchObject({
        displayMode: 'fullscreen',
        containerDimensions: { width: 800, height: 500 },
      })
      await app.close()
    })
  })
})
