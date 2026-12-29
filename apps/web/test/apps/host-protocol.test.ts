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
  })

  describe('ui/message', () => {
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
