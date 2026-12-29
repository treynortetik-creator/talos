import { AgentConfig } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { attachShell } from '../../src/features/native/attach.ts'
import {
  captureThread,
  handleCaptureDrop,
  noteViewedThread,
  resetCaptureState,
} from '../../src/features/native/capture.ts'
import { startNativeNotify } from '../../src/features/native/notify.ts'
import { useTerminalSessions } from '../../src/features/terminal/sessions.ts'
import { useRunResults } from '../../src/features/threads/runResults.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { createDesktopPlatform } from '../../src/lib/native/adapters.ts'
import { createShellBridge } from '../../src/lib/native/bridge.ts'
import { detectShell } from '../../src/lib/native/detect.ts'
import type { Shell } from '../../src/lib/native/shell.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

describe('attach', () => {
  const config = AgentConfig.parse(readyFixture.agent_config)
  const threadId = config.threads[0]?.id ?? 'general'

  function setup(pinned: boolean) {
    const posted: Array<Record<string, unknown>> = []
    const bridge = createShellBridge({ post: (m) => posted.push(m as Record<string, unknown>) })
    const listeners: Record<string, Array<(f: unknown, meta?: { catchup?: boolean }) => void>> = {}
    const sendMessage = vi.fn(async () => ({ clientMsgId: 'x', state: 'sent' as const }))
    const threads = config.threads
    const store = createStore(() => ({ ...initialClientState(), config, devicePinned: pinned, threads }))
    const client = {
      store,
      sendMessage,
      onFrame(type: string, fn: (f: unknown, meta?: { catchup?: boolean }) => void) {
        listeners[type] = [...(listeners[type] ?? []), fn]
        return () => {}
      },
    } as unknown as TalosClient
    const shell = { kind: 'desktop', bridge, platform: {} } as unknown as Shell
    function emit(t: string, f: unknown, meta?: { catchup?: boolean }) {
      for (const l of listeners[t] ?? []) l(f, meta)
    }
    return { posted, bridge, client, shell, sendMessage, emit }
  }

  beforeEach(() => useSession.setState({ status: 'anon' }))

  describe('attachShell', () => {
    it('before sign-in and after sign-out the shell hears no threads and no badge', () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      const threadsMsgs = () => t.posted.filter((m) => m.type === 'threads')
      expect(threadsMsgs().at(-1)).toMatchObject({ items: [] }) // anon: cached store is not leaked
      useSession.setState({ status: 'authed' })
      expect(((threadsMsgs().at(-1)?.items as unknown[] | undefined) ?? []).length).toBeGreaterThan(0)
      useSession.setState({ status: 'anon' })
      expect(threadsMsgs().at(-1)).toMatchObject({ items: [] })
      expect(t.posted.filter((m) => m.type === 'badge').at(-1)).toMatchObject({ count: 0 })
    })
    it('compose before sign-in sends nothing; after sign-in sends one message', async () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      expect(t.bridge.receive({ type: 'compose', thread_id: threadId, text: 'hello' })).toBe(false) // the shell is told no
      expect(t.sendMessage).not.toHaveBeenCalled()
      useSession.setState({ status: 'authed' })
      expect(await t.bridge.receive({ type: 'compose', thread_id: threadId, text: 'hello' })).toBe(true)
      expect(t.bridge.receive({ type: 'compose', thread_id: threadId, text: '   ' })).toBe(false)
      expect(t.sendMessage).toHaveBeenCalledTimes(1)
      expect(t.sendMessage).toHaveBeenCalledWith({ threadId, text: 'hello' })
    })
    it('words for the box are taken only once they lie in the stored draft, and are there once', async () => {
      const t = setup(true)
      const storage = createMemoryStorage()
      vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('storage write failed'))
      attachShell(t.shell, t.client, { storage })
      useSession.setState({ status: 'authed' })
      const words = { type: 'compose', thread_id: threadId, text: 'half a line', draft: true }
      expect(await t.bridge.receive(words)).toBe(false)
      expect([await t.bridge.receive(words), await t.bridge.receive(words)]).toEqual([true, true])
      expect(await storage.get('drafts', threadId)).toBe('half a line')
      expect(t.sendMessage).not.toHaveBeenCalled()
    })
    it('compose answers true only after the message is signed and stored, and false when that fails', async () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      useSession.setState({ status: 'authed' })
      const stored = Promise.withResolvers<{ clientMsgId: string; state: 'sent' }>()
      t.sendMessage.mockReturnValueOnce(stored.promise)
      const answer = t.bridge.receive({ type: 'compose', thread_id: threadId, text: 'hello' })
      expect(answer).toBeInstanceOf(Promise) // not true yet: the shell must wait
      let settled = false
      void (answer as Promise<boolean>).then(() => {
        settled = true
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(settled).toBe(false)
      stored.resolve({ clientMsgId: 'x', state: 'sent' })
      expect(await answer).toBe(true)
      // The device key, the storage write or a sign-out race can make signing and storing throw: the shell is told no.
      t.sendMessage.mockRejectedValueOnce(new Error('storage write failed'))
      expect(await t.bridge.receive({ type: 'compose', thread_id: threadId, text: 'again' })).toBe(false)
    })
  })

  describe('startNativeNotify', () => {
    const reply = (over: Record<string, unknown> = {}) => ({
      type: 'reply',
      message: { author: 'agent', thread_id: threadId, text: 'SECRET BODY' },
      ...over,
    })
    it('hidden page + reply frame -> exactly one notify with fixed text only', () => {
      const t = setup(true)
      startNativeNotify(t.client, t.bridge, { background: () => true, now: () => new Date('2026-01-05T18:00:00Z') })
      t.emit('reply', reply())
      const n = t.posted.filter((m) => m.type === 'notify')
      expect(n).toHaveLength(1)
      expect(JSON.stringify(n[0])).not.toContain('SECRET')
    })
    // "Always allow": a send that went out without a card is never unseen. Like the relay's sent_always_allowed push, it goes
    // through the master switch, quiet hours and thread alerts, with fixed words, and opens its thread.
    it('a sent_always_allowed line notifies even with every alert off, fixed words only, and opens its thread', () => {
      const t = setup(true)
      t.client.store.setState({
        config: {
          ...config,
          notifications: { ...config.notifications, master: false },
          threads: config.threads.map((x) => ({ ...x, notify: 'off' as const })),
        },
      } as never)
      startNativeNotify(t.client, t.bridge, { background: () => true, now: () => new Date('2026-01-05T18:00:00Z') })
      const line =
        'Allowed without a card (you always allow emails): SECRET TITLE. To stop: Settings → Privacy & sharing → Approvals → Always allowed.'
      t.emit(
        'reply',
        reply({ message: { author: 'system', thread_id: threadId, text: line }, sent_always_allowed: true }),
      )
      const n = t.posted.filter((m) => m.type === 'notify')
      expect(n).toHaveLength(1)
      expect(n[0]).toMatchObject({
        navigate: `/t/${threadId}`,
      })
      expect(JSON.stringify(n[0])).not.toContain('SECRET')
    })
    // The bridge's own notice that a shell was opened: through quiet hours and the master switch, in fixed words, never on the device
    // that opened it, and only for exactly that line.
    describe('a shell opened on the Mac', () => {
      const fixed = 'A shell on your Mac was opened from Test Phone.'
      const notice = (over: Record<string, unknown> = {}) =>
        reply({
          message: { author: 'system', thread_id: threadId, text: fixed, format: 'plain' },
          shell_opened: { device_id: 'd_bbbbbbbbbbbbbbbbbbbb' },
          ...over,
        })
      it('notifies another device even with every alert off, in fixed words that carry no device name', () => {
        const t = setup(true)
        t.client.store.setState({
          deviceId: 'd_aaaaaaaaaaaaaaaaaaaa',
          config: {
            ...config,
            notifications: { ...config.notifications, master: false },
            threads: config.threads.map((x) => ({ ...x, notify: 'off' as const })),
          },
        } as never)
        startNativeNotify(t.client, t.bridge, { background: () => true, now: () => new Date('2026-01-05T18:00:00Z') })
        t.emit('reply', notice())
        const n = t.posted.filter((m) => m.type === 'notify')
        expect(n).toHaveLength(1)
        expect(JSON.stringify(n[0])).not.toContain('Test Phone')
      })
    })
  })

  describe("the Terminal screen's messages from the Mac", () => {
    const sessions = {
      type: 'terminal_sessions',
      items: [{ id: 'main', name: 'Main', state: 'live', key: '1', panel: 'terminal', action: null, detail: '' }],
    }
    beforeEach(() => useTerminalSessions.getState().reset())
    it('a list or a Resume answer before sign-in is refused and stored nowhere', () => {
      const t = setup(true) // device pinned, but no session
      attachShell(t.shell, t.client)
      expect(t.bridge.receive(sessions)).toBe(false)
      expect(t.bridge.receive({ type: 'terminal_resume_result', thread_id: 'p', outcome: 'asked' })).toBe(false)
      expect(useTerminalSessions.getState().items).toBeNull()
      expect(useTerminalSessions.getState().resume).toEqual({})
    })
    it('signed in, both are stored; signing out drops the thread names the list held', () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      useSession.setState({ status: 'authed' })
      expect(t.bridge.receive(sessions)).toBe(true)
      expect(t.bridge.receive({ type: 'terminal_resume_result', thread_id: 'p', outcome: 'park_pending' })).toBe(true)
      expect(useTerminalSessions.getState().items).toHaveLength(1)
      expect(useTerminalSessions.getState().resume.p).toMatchObject({ outcome: 'park_pending' })
      useSession.setState({ status: 'anon' })
      expect(useTerminalSessions.getState().items).toBeNull()
      expect(useTerminalSessions.getState().resume).toEqual({})
    })
    it('terminal_select is refused before sign-in and, signed in, asks the screen to switch tab', () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      expect(t.bridge.receive({ type: 'terminal_select', session: 'trip' })).toBe(false)
      expect(useTerminalSessions.getState().selectRequest).toBeNull()
      useSession.setState({ status: 'authed' })
      expect(t.bridge.receive({ type: 'terminal_select', session: 'trip' })).toBe(true)
      expect(useTerminalSessions.getState().selectRequest).toMatchObject({ id: 'trip' })
      expect(t.bridge.receive({ type: 'terminal_select', session: '=agent' })).toBe(false)
    })
  })

  describe('run_result from the Mac app', () => {
    const ok = { type: 'run_result', client_msg_id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3', ok: true }
    beforeEach(() => useRunResults.getState().reset())
    it('is refused before sign-in and stored nowhere', () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      expect(t.bridge.receive(ok)).toBe(false)
      expect(useRunResults.getState().byId).toEqual({})
    })
    it('signing out drops what it kept', () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      useSession.setState({ status: 'authed' })
      expect(t.bridge.receive(ok)).toBe(true)
      expect(useRunResults.getState().byId[ok.client_msg_id]).toBeDefined()
      useSession.setState({ status: 'anon' })
      expect(useRunResults.getState().byId).toEqual({})
    })
  })
})

// The screenshot hotkey's web half (capture_drop -> a pending attachment in a thread's composer, answered by capture_ack).
describe('capture', () => {
  const config = AgentConfig.parse(readyFixture.agent_config)
  const threads = [
    ...config.threads,
    { ...(config.threads[0] as (typeof config.threads)[number]), id: 'trip', name: 'Trip' },
    { ...(config.threads[0] as (typeof config.threads)[number]), id: 'old', name: 'Old', archived: true },
  ]

  // The PNG signature and an IHDR header stating the size: all the page reads (it never decodes the image itself).
  const pngB64 = (w: number, h: number) => {
    const b = new Uint8Array(33)
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
    const v = new DataView(b.buffer)
    v.setUint32(16, w)
    v.setUint32(20, h)
    return btoa(String.fromCharCode(...b))
  }
  const PNG_B64 = pngB64(100, 80)
  const drop = (over: Record<string, unknown> = {}) => ({
    type: 'capture_drop' as const,
    req: 'r1',
    thread_id: null,
    mime: 'image/png' as const,
    data_b64: PNG_B64,
    width: 100,
    height: 80,
    mode: 'region' as const,
    ...over,
  })

  function setup(pinned = true) {
    const posted: Array<Record<string, unknown>> = []
    const bridge = createShellBridge({ post: (m) => posted.push(m as Record<string, unknown>) })
    const store = createStore(() => ({ ...initialClientState(), config, devicePinned: pinned, threads }))
    const client = { store, sendMessage: vi.fn(), onFrame: () => () => {} } as unknown as TalosClient
    const shell = { kind: 'desktop', bridge, platform: {} } as unknown as Shell
    const nav = vi.fn()
    return { posted, bridge, client, shell, nav, acks: () => posted.filter((m) => m.type === 'capture_ack') }
  }
  const dropped = (thread: string) => useComposerStore.getState().dropped[thread] ?? []
  // What the composer does when it mounts: takes the files waiting for its thread.
  const composerTakes = (thread: string) => useComposerStore.getState().takeDropped(thread)

  beforeEach(() => {
    useSession.setState({ status: 'authed' })
    useComposerStore.setState({ dropped: {}, dropFocus: {}, chips: {} })
    resetCaptureState()
  })
  afterEach(() => vi.useRealTimers())

  describe('capture_drop', () => {
    it('goes into the composer of the thread last on screen, asks for focus, opens that thread, and acks once it is taken', async () => {
      const t = setup()
      attachShell(t.shell, t.client, { nav: t.nav })
      noteViewedThread('trip')
      const answer = t.bridge.receive(drop())
      expect(dropped('trip')).toHaveLength(1)
      expect(dropped('trip')[0]?.type).toBe('image/png')
      expect(useComposerStore.getState().dropFocus.trip).toBe(true)
      expect(t.nav).toHaveBeenCalledWith('/t/trip')
      expect(t.acks()).toEqual([]) // not yet: the composer has not taken it
      composerTakes('trip')
      expect(await answer).toBe(true)
      expect(t.acks()).toEqual([{ type: 'capture_ack', req: 'r1', ok: true }])
      expect(t.client.sendMessage).not.toHaveBeenCalled() // nothing is sent until the owner sends
    })
    it('goes to the thread pinned in the Mac app, but never to an archived one', () => {
      const t = setup()
      noteViewedThread('trip')
      expect(captureThread(t.client, 'general')).toBe('general')
      expect(captureThread(t.client, 'old')).toBe('trip')
    })
    it('a sign-out while it waits wipes it: answered not_signed_in, never ok', async () => {
      const t = setup()
      noteViewedThread('trip')
      const sent: unknown[] = []
      const done = handleCaptureDrop(drop(), {
        ...t,
        signedIn: () => true,
        send: (a) => sent.push(a),
      })
      expect(dropped('trip')).toHaveLength(1)
      resetComposer() // what a sign-out does
      await done
      expect(sent).toEqual([{ type: 'capture_ack', req: 'r1', ok: false, reason: 'not_signed_in' }])
    })
  })
})

describe('shell', () => {
  const UA = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 TalosDesktop/1.0'
  const handler = () => ({ postMessage: () => {} })
  function desktopScope(over: Record<string, unknown> = {}) {
    const webkit = { messageHandlers: { talos: handler() } }
    const s: Record<string, unknown> = { webkit, navigator: { userAgent: UA }, ...over }
    s.top = s
    return s
  }

  describe('detectShell', () => {
    it('an iframe (top is another window) is never a shell', () => {
      const s = desktopScope()
      expect(detectShell(s)).toBe('desktop')
      s.top = {}
      expect(detectShell(s)).toBe('none')
      const cap = { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' }, top: {} }
      expect(detectShell(cap)).toBe('none')
    })
  })

  describe('shell bridge', () => {
    it('dispatches valid native -> web messages and drops the rest', () => {
      const b = createShellBridge({ post() {} })
      const compose = vi.fn()
      const navigate = vi.fn()
      b.setHandlers({ compose, navigate })
      expect(b.receive(JSON.stringify({ type: 'compose', thread_id: 'general', text: 'hi' }))).toBe(true)
      expect(compose).toHaveBeenCalledTimes(1)
      expect(b.receive({ type: 'navigate', path: '/t/general' })).toBe(true)
      // the media space, protocol-relative and absolute targets never navigate
      for (const path of ['/media/x', '//evil.com', 'https://evil.com', '/%6dedia/x', '/\\evil.com'])
        expect(b.receive({ type: 'navigate', path })).toBe(false)
      expect(navigate).toHaveBeenCalledTimes(1)
      for (const invalid of ['not json', { type: 'eval', js: '1' }]) expect(b.receive(invalid)).toBe(false)
      expect(b.receive({ type: 'compose', thread_id: 'general', text: 'hi', extra: 1 })).toBe(false)
      expect(compose).toHaveBeenCalledTimes(1)
    })
  })

  describe('adapters', () => {
    it('desktop: external links go to the shell, only http, https and mailto', () => {
      const post = vi.fn()
      const p = createDesktopPlatform(createShellBridge({ post }))
      expect(p.openExternal('https://example.com/a')).toBe(true)
      for (const url of ['javascript:alert(1)', 'file:///etc/passwd']) expect(p.openExternal(url)).toBe(false)
      expect(p.openExternal('http://example.com')).toBe(true)
      expect(p.openExternal('mailto:a@example.com')).toBe(true)
      expect(post.mock.calls.map(([m]) => m.url)).toEqual([
        'https://example.com/a',
        'http://example.com',
        'mailto:a@example.com',
      ])
    })
  })
})
