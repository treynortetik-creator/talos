import { AgentConfig, buildPushPayload, MAX_MESSAGE_ATTACHMENTS } from '@talos-app/protocol'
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
import { nativeNotification, startNativeNotify } from '../../src/features/native/notify.ts'
import { useTerminalSessions } from '../../src/features/terminal/sessions.ts'
import { useRunResults } from '../../src/features/threads/runResults.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { capacitorPlatform, isNativeShell } from '../../src/lib/native'
import { createDesktopPlatform } from '../../src/lib/native/adapters.ts'
import { createShellBridge } from '../../src/lib/native/bridge.ts'
import { detectShell } from '../../src/lib/native/detect.ts'
import { installShell, type Shell } from '../../src/lib/native/shell.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

describe('attach', () => {
  const config = AgentConfig.parse(readyFixture.agent_config)
  const threadId = config.threads[0]?.id ?? 'general'

  function setup(pinned: boolean) {
    const posted: Array<Record<string, unknown>> = []
    const bridge = createShellBridge({ post: (m) => posted.push(m as Record<string, unknown>) })
    const listeners: Record<string, Array<(f: unknown, meta?: { catchup?: boolean }) => void>> = {}
    const sendMessage = vi.fn(async () => ({ clientMsgId: 'x', state: 'sent' as const }))
    const store = createStore(() => ({
      ...initialClientState(),
      config,
      devicePinned: pinned,
      threads: config.threads,
    }))
    const client = {
      store,
      sendMessage,
      onFrame(type: string, fn: (f: unknown, meta?: { catchup?: boolean }) => void) {
        const list = listeners[type] ?? []
        listeners[type] = list
        list.push(fn)
        return () => {}
      },
    } as unknown as TalosClient
    const shell = { kind: 'desktop', bridge, platform: {} } as unknown as Shell
    return {
      posted,
      bridge,
      client,
      shell,
      sendMessage,
      emit: (t: string, f: unknown, meta?: { catchup?: boolean }) => {
        for (const l of listeners[t] ?? []) l(f, meta)
      },
    }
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
    it('ready is sent again with signed_in true once the Mac pins the device', () => {
      const t = setup(false)
      useSession.setState({ status: 'authed' })
      attachShell(t.shell, t.client)
      t.client.store.setState({ devicePinned: true })
      const readies = t.posted.filter((m) => m.type === 'ready')
      expect(readies.at(0)).toMatchObject({ signed_in: false })
      expect(readies.at(-1)).toMatchObject({ signed_in: true })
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
      const put = vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('storage write failed'))
      attachShell(t.shell, t.client, { storage })
      useSession.setState({ status: 'authed' })
      const words = { type: 'compose', thread_id: threadId, text: 'half a line', draft: true }
      expect(await t.bridge.receive(words)).toBe(false)
      expect([await t.bridge.receive(words), await t.bridge.receive(words)]).toEqual([true, true])
      expect(await storage.get('drafts', threadId)).toBe('half a line')
      expect([put.mock.calls.length, t.sendMessage.mock.calls.length]).toEqual([2, 0])
    })
    it('compose answers true only after the message is signed and stored, and false when that fails', async () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      useSession.setState({ status: 'authed' })
      let stored: (v: { clientMsgId: string; state: 'sent' }) => void = () => {}
      t.sendMessage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            stored = resolve
          }),
      )
      const answer = t.bridge.receive({ type: 'compose', thread_id: threadId, text: 'hello' })
      expect(answer).toBeInstanceOf(Promise) // not true yet: the shell must wait
      let settled = false
      void (answer as Promise<boolean>).then(() => {
        settled = true
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(settled).toBe(false)
      stored({ clientMsgId: 'x', state: 'sent' })
      expect(await answer).toBe(true)
      // The device key, the storage write or a sign-out race can make signing and storing throw: the shell is told no.
      t.sendMessage.mockRejectedValueOnce(new Error('storage write failed'))
      expect(await t.bridge.receive({ type: 'compose', thread_id: threadId, text: 'again' })).toBe(false)
    })
    it('the door an older Mac app uses stays a plain boolean; the door a newer one uses is a promise that waits for the save', async () => {
      // An older Mac app reads `receive` with evaluateJavaScript, which cannot take a promise: a promise there reads as
      // "not taken" for a message that was stored, and every retry would send it again.
      const scope: Record<string, unknown> = {
        webkit: { messageHandlers: { talos: { postMessage: () => {} } } },
        navigator: { userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 TalosDesktop/1.0' },
      }
      scope.top = scope
      const shell = installShell(scope)
      if (!shell) throw new Error('the test shell did not install')
      const door = scope.talosNative as { receive(raw: string): unknown; receiveAck(raw: string): Promise<boolean> }
      const t = setup(true)
      attachShell(shell, t.client)
      const compose = JSON.stringify({ type: 'compose', thread_id: threadId, text: 'hello' })

      expect(door.receive(compose)).toBe(false) // not signed in: refused, same as before
      useSession.setState({ status: 'authed' })
      let stored: (v: { clientMsgId: string; state: 'sent' }) => void = () => {}
      t.sendMessage.mockImplementationOnce(() => new Promise((resolve) => (stored = resolve)))
      expect(door.receive(compose)).toBe(true) // a real boolean at once, while the save has not finished
      t.sendMessage.mockRejectedValueOnce(new Error('storage write failed'))
      expect(door.receive(compose)).toBe(true) // it never was an answer about the save
      stored({ clientMsgId: 'x', state: 'sent' })

      let pendingStore: (v: { clientMsgId: string; state: 'sent' }) => void = () => {}
      t.sendMessage.mockImplementationOnce(() => new Promise((resolve) => (pendingStore = resolve)))
      const ack = door.receiveAck(compose)
      expect(ack).toBeInstanceOf(Promise)
      let settled = false
      void ack.then(() => {
        settled = true
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(settled).toBe(false)
      pendingStore({ clientMsgId: 'x', state: 'sent' })
      expect(await ack).toBe(true)
      t.sendMessage.mockRejectedValueOnce(new Error('storage write failed'))
      expect(await door.receiveAck(compose)).toBe(false)
      expect(await door.receiveAck('not json')).toBe(false)
    })
    it('enroll_code goes to /enroll#code; navigate stays in scope', () => {
      const t = setup(false)
      const goto = vi.fn()
      const nav = vi.fn()
      attachShell(t.shell, t.client, { goto, nav })
      t.bridge.receive({ type: 'enroll_code', code: '0123456789ABCDEFGHJKMNPQRS' })
      expect(goto).toHaveBeenCalledWith('/enroll#0123456789ABCDEFGHJKMNPQRS')
      t.bridge.receive({ type: 'navigate', path: '/t/general' })
      t.bridge.receive({ type: 'navigate', path: '//evil.com' })
      t.bridge.receive({ type: 'navigate', path: '/media/x' })
      expect(nav).toHaveBeenCalledTimes(1)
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
    it('a replayed (catch-up) reply or card makes no banner; the same live frames do', () => {
      const t = setup(true)
      startNativeNotify(t.client, t.bridge, { background: () => true, now: () => new Date('2026-01-05T18:00:00Z') })
      const card = { type: 'card.create', card: { id: 'c1', thread_id: threadId } }
      const sentAlways = reply({
        sent_always_allowed: true,
        message: { author: 'system', thread_id: threadId, text: 'x' },
      })
      t.emit('reply', reply(), { catchup: true })
      t.emit('reply', sentAlways, { catchup: true })
      t.emit('card.create', card, { catchup: true })
      expect(t.posted.filter((m) => m.type === 'notify')).toHaveLength(0)
      t.emit('reply', reply(), { catchup: false })
      t.emit('reply', reply())
      t.emit('card.create', card)
      expect(t.posted.filter((m) => m.type === 'notify')).toHaveLength(3)
    })
    it('visible page, silent reply and owner message make none', () => {
      const t = setup(true)
      let bg = false
      startNativeNotify(t.client, t.bridge, { background: () => bg, now: () => new Date('2026-01-05T18:00:00Z') })
      t.emit('reply', reply())
      bg = true
      t.emit('reply', reply({ silent: true }))
      t.emit('reply', reply({ message: { author: 'owner', thread_id: threadId } }))
      expect(t.posted.filter((m) => m.type === 'notify')).toHaveLength(0)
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
        body: expect.stringMatching(/sent something you always allow$/),
        navigate: `/t/${threadId}`,
      })
      expect(JSON.stringify(n[0])).not.toContain('SECRET')
    })
    it('a sent_always_allowed line makes a banner with the window in front too (the owner may be in another thread), never when silent', () => {
      const t = setup(true)
      startNativeNotify(t.client, t.bridge, { background: () => false, now: () => new Date('2026-01-05T18:00:00Z') })
      const msg = { author: 'system', thread_id: threadId, text: 'x' }
      t.emit('reply', reply({ message: msg, sent_always_allowed: true }))
      expect(t.posted.filter((m) => m.type === 'notify')).toHaveLength(1)
      t.emit('reply', reply({ message: msg, sent_always_allowed: true, silent: true }))
      expect(t.posted.filter((m) => m.type === 'notify')).toHaveLength(1)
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
        expect(n[0]).toMatchObject({ body: 'A shell on your Mac was opened' })
        expect(JSON.stringify(n[0])).not.toContain('Test Phone')
      })

      it('says nothing on the device that opened it', () => {
        const t = setup(true)
        t.client.store.setState({ deviceId: 'd_bbbbbbbbbbbbbbbbbbbb' } as never)
        startNativeNotify(t.client, t.bridge, { background: () => true, now: () => new Date('2026-01-05T18:00:00Z') })
        t.emit('reply', notice())
        expect(t.posted.filter((m) => m.type === 'notify')).toHaveLength(0)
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
    it('signed in, it is kept by message id, with its reason; a bad one (text, unknown reason) is refused', () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      useSession.setState({ status: 'authed' })
      expect(t.bridge.receive(ok)).toBe(true)
      expect(
        t.bridge.receive({ ...ok, client_msg_id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V4', ok: false, reason: 'expired' }),
      ).toBe(true)
      expect(useRunResults.getState().byId).toEqual({
        m_01JBF3V7Q8K2M4N6P8R0S1T2V3: { ok: true },
        m_01JBF3V7Q8K2M4N6P8R0S1T2V4: { ok: false, reason: 'expired' },
      })
      expect(t.bridge.receive({ ...ok, text: 'ls' })).toBe(false)
      expect(t.bridge.receive({ ...ok, ok: false, reason: 'because' })).toBe(false)
    })
    it('signing out drops what it kept', () => {
      const t = setup(true)
      attachShell(t.shell, t.client)
      useSession.setState({ status: 'authed' })
      t.bridge.receive(ok)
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
      expect(dropped('trip')[0]?.name).toMatch(/^Screenshot \d{4}-\d\d-\d\d at \d\d\.\d\d\.\d\d\.png$/)
      expect(useComposerStore.getState().dropFocus.trip).toBe(true)
      expect(t.nav).toHaveBeenCalledWith('/t/trip')
      expect(t.acks()).toEqual([]) // not yet: the composer has not taken it
      composerTakes('trip')
      expect(await answer).toBe(true)
      expect(t.acks()).toEqual([{ type: 'capture_ack', req: 'r1', ok: true }])
      expect(t.client.sendMessage).not.toHaveBeenCalled() // nothing is sent until the owner sends
    })

    it('a thread already holding the most files one message carries: answered ok, nothing dropped, the composer there says why', async () => {
      const t = setup()
      attachShell(t.shell, t.client, { nav: t.nav })
      noteViewedThread('trip')
      const chip = (i: number) => ({ key: `k${i}`, name: `f${i}.txt`, state: 'ready' as const })
      useComposerStore.setState({ chips: { trip: Array.from({ length: MAX_MESSAGE_ATTACHMENTS }, (_, i) => chip(i)) } })
      const answer = t.bridge.receive(drop())
      // answered at once, not after the wait for a composer that will never take it; the Mac app is not told "no thread"
      expect(t.acks()).toEqual([{ type: 'capture_ack', req: 'r1', ok: true }])
      expect(dropped('trip')).toHaveLength(0)
      expect(useComposerStore.getState().notices.trip).toBe(
        `Only ${MAX_MESSAGE_ATTACHMENTS} files fit in one message. 1 was not added.`,
      )
      expect(t.nav).toHaveBeenCalledWith('/t/trip')
      await answer
    })

    it('goes to the thread pinned in the Mac app, but never to an archived one', () => {
      const t = setup()
      noteViewedThread('trip')
      expect(captureThread(t.client, 'general')).toBe('general')
      expect(captureThread(t.client, 'old')).toBe('trip')
    })

    it('not signed in: answered not_signed_in, nothing in any composer', async () => {
      useSession.setState({ status: 'anon' })
      const t = setup()
      attachShell(t.shell, t.client, { nav: t.nav })
      await t.bridge.receive(drop())
      expect(t.acks()).toEqual([{ type: 'capture_ack', req: 'r1', ok: false, reason: 'not_signed_in' }])
      expect(useComposerStore.getState().dropped).toEqual({})
      expect(t.nav).not.toHaveBeenCalled()
    })

    it('a sign-out while it waits wipes it: answered not_signed_in, never ok', async () => {
      const t = setup()
      noteViewedThread('trip')
      const sent: unknown[] = []
      const done = handleCaptureDrop(drop(), {
        client: t.client,
        signedIn: () => true,
        nav: t.nav,
        send: (a) => sent.push(a),
      })
      expect(dropped('trip')).toHaveLength(1)
      resetComposer() // what a sign-out does
      await done
      expect(sent).toEqual([{ type: 'capture_ack', req: 'r1', ok: false, reason: 'not_signed_in' }])
    })

    it('a composer that never takes it in time: answered no_thread, and the image is taken back', async () => {
      vi.useFakeTimers()
      const t = setup()
      noteViewedThread('trip')
      const sent: unknown[] = []
      const done = handleCaptureDrop(drop(), {
        client: t.client,
        signedIn: () => true,
        nav: t.nav,
        send: (a) => sent.push(a),
        takeMs: 1000,
      })
      expect(dropped('trip')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1000)
      await done
      expect(sent).toEqual([{ type: 'capture_ack', req: 'r1', ok: false, reason: 'no_thread' }])
      expect(dropped('trip')).toHaveLength(0)
      // the focus request went with it: a later ordinary drop does not take the focus
      expect(useComposerStore.getState().takeDropFocus('trip')).toBe(false)
    })
  })
})

describe('shell', () => {
  const UA = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 TalosDesktop/1.0'
  const handler = () => ({ postMessage: () => {} })
  function desktopScope(over: Record<string, unknown> = {}) {
    const s: Record<string, unknown> = {
      webkit: { messageHandlers: { talos: handler() } },
      navigator: { userAgent: UA },
      ...over,
    }
    s.top = s
    return s
  }

  describe('detectShell', () => {
    it('is desktop with the handler AND the UA suffix in the top frame', () => {
      expect(detectShell(desktopScope())).toBe('desktop')
    })
    it('an iframe (top is another window) is never a shell', () => {
      const s = desktopScope()
      s.top = {}
      expect(detectShell(s)).toBe('none')
      const cap = { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' }, top: {} }
      expect(detectShell(cap)).toBe('none')
    })
  })

  describe('shell bridge', () => {
    it('posts only valid web -> native messages', () => {
      const post = vi.fn()
      const b = createShellBridge({ post })
      expect(b.send({ type: 'badge', count: 2 })).toBe(true)
      expect(post).toHaveBeenCalledWith({ type: 'badge', count: 2 })
      expect(b.send({ type: 'open_external', url: 'javascript:alert(1)' } as never)).toBe(false)
      expect(post).toHaveBeenCalledTimes(1)
    })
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
      expect(b.receive('not json')).toBe(false)
      expect(b.receive({ type: 'eval', js: '1' })).toBe(false)
      expect(b.receive({ type: 'compose', thread_id: 'general', text: 'hi', extra: 1 })).toBe(false)
      expect(compose).toHaveBeenCalledTimes(1)
    })
    it('a handler that returns a promise makes receive answer with that promise: true when it resolves, false when it rejects', async () => {
      const b = createShellBridge({ post() {} })
      const compose = vi.fn(async () => {})
      b.setHandlers({ compose })
      const msg = { type: 'compose', thread_id: 'general', text: 'hi' }
      expect(await b.receive(msg)).toBe(true)
      compose.mockRejectedValueOnce(new Error('no'))
      expect(await b.receive(msg)).toBe(false)
    })
  })

  describe('adapters', () => {
    it('desktop: external links go to the shell, only http(s) and mailto', () => {
      const post = vi.fn()
      const p = createDesktopPlatform(createShellBridge({ post }))
      expect(p.openExternal('https://example.com/a')).toBe(true)
      expect(p.openExternal('javascript:alert(1)')).toBe(false)
      expect(p.openExternal('file:///etc/passwd')).toBe(false)
      expect(post).toHaveBeenCalledTimes(1)
      expect(p.installState()).toBe('installed')
      expect(p.isIos()).toBe(false)
      expect(p.push.permission()).toBe('unsupported')
      // V3 additions survive the spread
      expect(typeof p.audioSession.set).toBe('function')
      expect(typeof p.wakeLock.acquire).toBe('function')
      expect(typeof p.mediaSession.set).toBe('function')
      expect(typeof p.speech.speak).toBe('function')
    })
    it('desktop: http is refused like the browser adapter, https and mailto pass', () => {
      const post = vi.fn()
      const p = createDesktopPlatform(createShellBridge({ post }))
      expect(p.openExternal('http://example.com')).toBe(false)
      expect(p.openExternal('mailto:a@example.com')).toBe(true)
      expect(post).toHaveBeenCalledTimes(1)
    })
  })

  describe('nativeNotification', () => {
    const cfg = AgentConfig.parse(readyFixture.agent_config)
    const tid = cfg.threads[0]?.id ?? 'general'
    it('equals the push builder output and carries no message text', () => {
      const n = nativeNotification({ template: 'reply', thread_id: tid }, cfg, new Date('2026-01-05T18:00:00Z'))
      const b = buildPushPayload({ template: 'reply', thread_id: tid }, cfg).notification
      expect(n).toEqual({ title: b.title, body: b.body, navigate: b.navigate, ...(b.tag ? { tag: b.tag } : {}) })
    })
    it('respects master off, thread off and needs_you-only', () => {
      const now = new Date('2026-01-05T18:00:00Z')
      expect(
        nativeNotification(
          { template: 'reply' },
          { ...cfg, notifications: { ...cfg.notifications, master: false } },
          now,
        ),
      ).toBeNull()
      const off = { ...cfg, threads: cfg.threads.map((t) => ({ ...t, notify: 'off' as const })) }
      expect(nativeNotification({ template: 'reply', thread_id: tid }, off, now)).toBeNull()
      const ny = { ...cfg, threads: cfg.threads.map((t) => ({ ...t, notify: 'needs_you' as const })) }
      expect(nativeNotification({ template: 'reply', thread_id: tid }, ny, now)).toBeNull()
      expect(nativeNotification({ template: 'needs_you', thread_id: tid }, ny, now)).not.toBeNull()
      expect(nativeNotification({ template: 'reply' }, null, now)).toBeNull()
    })
  })
})

// O20: the Mac shell hears each thread's real name, not "A thread".
describe('thread names', () => {
  const base = AgentConfig.parse(readyFixture.agent_config)

  function run(
    names: Array<{ id: string; name: string; kind: 'fixed' | 'agent' }>,
    mode: 'all' | 'fixed_only' | 'none',
  ) {
    const posted: Array<Record<string, unknown>> = []
    const bridge = createShellBridge({ post: (m) => posted.push(m as Record<string, unknown>) })
    const threads = names.map((n, i) => ({
      ...base.threads[0],
      ...n,
      archived: false,
      order: i,
    })) as typeof base.threads
    const config = { ...base, notifications: { show_thread_names: mode } } as typeof base
    const store = createStore(() => ({ ...initialClientState(), config, devicePinned: true, threads }))
    const client = { store, sendMessage: async () => ({}), onFrame: () => () => {} } as unknown as TalosClient
    attachShell({ kind: 'desktop', bridge, platform: {} } as unknown as Shell, client)
    return posted.filter((m) => m.type === 'threads').at(-1)?.items as Array<{ id: string; name: string }>
  }

  beforeEach(() => useSession.setState({ status: 'authed' }))

  describe('the threads message to the Mac shell', () => {
    const cases = [
      { id: 'general', name: 'General', kind: 'fixed' as const },
      { id: 'trip', name: 'Trip to Lisbon', kind: 'agent' as const },
      { id: 'tax', name: 'Taxes 2026', kind: 'agent' as const },
    ]
    for (const mode of ['fixed_only', 'all', 'none'] as const) {
      it(`carries real names for fixed and agent threads under show_thread_names=${mode}`, () => {
        const items = run(cases, mode)
        expect(items.map((i) => i.name)).toEqual(['General', 'Trip to Lisbon', 'Taxes 2026'])
        expect(items.some((i) => i.name === 'A thread')).toBe(false)
      })
    }
  })

  describe('shellThreadName', () => {
    it('a very long name does not make the whole list invalid', () => {
      const items = run(
        [
          { id: 'general', name: 'y'.repeat(500), kind: 'fixed' },
          { id: 'trip', name: 'Trip', kind: 'agent' },
        ],
        'fixed_only',
      )
      expect(items.map((i) => i.id)).toEqual(['general', 'trip'])
    })
  })
})

describe('native', () => {
  describe('capacitorPlatform', () => {
    it('is ios inside the shell', () => {
      const scope = { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' } }
      expect(capacitorPlatform(scope)).toBe('ios')
      expect(isNativeShell(scope)).toBe(true)
    })
  })

  describe('isNativeShell is the iPhone shell only', () => {
    it('is false for a Capacitor Android web view and for a child frame', () => {
      expect(isNativeShell({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' } })).toBe(false)
      const ios = { isNativePlatform: () => true, getPlatform: () => 'ios' }
      expect(isNativeShell({ Capacitor: ios })).toBe(true)
      expect(isNativeShell({ Capacitor: ios, top: {} })).toBe(false)
      const win: Record<string, unknown> = { Capacitor: ios }
      win.top = win
      expect(isNativeShell(win)).toBe(true)
    })
  })
})
