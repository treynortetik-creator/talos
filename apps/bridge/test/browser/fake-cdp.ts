// A stand-in Chrome for the browser panel's tests: a WebSocket server speaking the few DevTools methods the bridge uses. It
// behaves like the real headless Chrome where the bridge depends on it: one tab is visible at a time, a screencast reports a
// visibility change, no picture goes out while three are unacked, and an unknown method or session is an error.

export type Call = { method: string; params: Record<string, unknown>; sessionId?: string }
type Tab = { targetId: string; url: string; title: string; type: string }
type Cast = { targetId: string; on: boolean; params: Record<string, unknown>; unacked: number }
type Socket = { send(s: string): unknown; close(): void }

const IN_FLIGHT = 3

/** A JPEG as far as the bridge reads one: the start marker, a frame header with the size, filler up to `bytes`, the end marker. */
export function fakeJpeg(width: number, height: number, bytes = 64, fill = 0x11): Uint8Array {
  const head = [0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]
  const out = new Uint8Array(Math.max(bytes, head.length + 2)).fill(fill)
  out.set(head)
  out.set([0xff, 0xd9], out.length - 2)
  return out
}

export class FakeCdp {
  calls: Call[] = []
  tabs: Tab[] = []
  active = ''
  /** The browser's history for Page.getNavigationHistory. */
  history = { currentIndex: 1, entries: [{ id: 11 }, { id: 12 }, { id: 13 }] }
  onBrowserClose: (() => void) | null = null
  /** A tab that closes when it is asked this method, and never answers it: what a real Chrome does with a closing tab. */
  dies = new Map<string, string>()
  /** Tabs that close just as their screencast starts: the news comes first, then the answer, which says it went well. */
  diesStarting = new Set<string>()
  /** Tabs that refuse to be attached to, this many times more. */
  refuse = new Map<string, number>()
  refuseAll = false
  /** Methods that are never answered: a Chrome that is up and wedged. */
  hang = new Set<string>()
  /** Methods answered this many times more, and never after that. */
  hangAfter = new Map<string, number>()
  /** Methods whose answer is held back until `release()`: a Chrome that is slow, not gone. */
  holding = new Set<string>()
  private held: Array<() => void> = []
  /** Lets the held commands through, in the order they came. */
  release(): void {
    for (const go of this.held.splice(0)) go()
  }
  /**
   * As with the agent's browser library attached: it has every page believe it is in front, so no screencast says one went out
   * of sight. Only the tab strip (`Target.getTargets` of type `tab`) tells which one is.
   */
  quiet = false
  /** The cookies set through Storage.setCookies, in order. */
  cookies: Array<Record<string, unknown>> = []
  /** A cookie of this name makes Storage.setCookies refuse its whole call, as Chrome does for a cookie it will not take. */
  refuseCookie: string | null = null
  private casts = new Map<string, Cast>()
  private sessions = new Map<string, string>()
  private sockets = new Set<Socket>()
  /** Tabs are TAB1, TAB2... in the order they are made, whatever sessions there have been. */
  private nextId = 0
  private nextSession = 0
  private server: ReturnType<typeof Bun.serve>

  constructor(tabs: Array<{ url: string; title?: string }> = [{ url: 'https://example.com/', title: 'Example' }]) {
    for (const t of tabs) this.add(t.url, t.title ?? '')
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req, server) =>
        server.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 404 }),
      websocket: {
        open: (ws) => void this.sockets.add(ws),
        close: (ws) => void this.sockets.delete(ws),
        message: (ws, text) => this.handle(ws, JSON.parse(String(text))),
      },
    })
  }

  get url(): string {
    return `ws://127.0.0.1:${this.server.port}/devtools/browser/fake`
  }
  get connections(): number {
    return this.sockets.size
  }
  stop(): void {
    this.server.stop(true)
  }
  /** Drops every connection, as a Chrome that died would. */
  drop(): void {
    for (const s of [...this.sockets]) s.close()
  }

  of(method: string): Call[] {
    return this.calls.filter((c) => c.method === method)
  }
  /** The sessions with a screencast running on this tab. */
  casting(targetId = this.active): string[] {
    return [...this.casts].filter(([, c]) => c.on && c.targetId === targetId).map(([s]) => s)
  }
  castParams(targetId = this.active): Record<string, unknown> | undefined {
    return this.casts.get(this.casting(targetId)[0] ?? '')?.params
  }
  unacked(targetId = this.active): number {
    return this.casts.get(this.casting(targetId)[0] ?? '')?.unacked ?? 0
  }

  /** The page drew: every running screencast of the tab gets the picture, unless three of its pictures are unacked. */
  paint(jpeg: Uint8Array, targetId = this.active, metadata: Record<string, number> = {}): number {
    let sent = 0
    for (const sessionId of this.casting(targetId)) {
      const c = this.casts.get(sessionId) as Cast
      if (c.unacked >= IN_FLIGHT) continue
      c.unacked++
      sent++
      this.emit(
        'Page.screencastFrame',
        {
          data: Buffer.from(jpeg).toString('base64'),
          sessionId: 1,
          metadata: { offsetTop: 0, pageScaleFactor: 1, deviceWidth: 1280, deviceHeight: 800, ...metadata },
        },
        sessionId,
      )
    }
    return sent
  }

  /** The agent (another client) opens a tab, which comes to the front unless it is opened behind. */
  openTab(url: string, title = '', behind = false): string {
    const t = this.add(url, title)
    this.emit('Target.targetCreated', { targetInfo: this.info(t) })
    if (!behind) this.show(t.targetId)
    return t.targetId
  }
  /** A script renames its page: Chrome says nothing of it. */
  retitle(targetId: string, title: string): void {
    ;(this.tabs.find((x) => x.targetId === targetId) as Tab).title = title
  }
  /** Brings a tab to the front. */
  show(targetId: string): void {
    const was = this.active
    this.active = targetId
    if (was === targetId) return
    for (const [sessionId, c] of this.casts) {
      if (!c.on || this.quiet) continue
      if (c.targetId === was) this.emit('Page.screencastVisibilityChanged', { visible: false }, sessionId)
      if (c.targetId === targetId) this.emit('Page.screencastVisibilityChanged', { visible: true }, sessionId)
    }
  }
  /** A tab is gone and Chrome has not said so. */
  vanish(targetId: string): void {
    this.tabs = this.tabs.filter((t) => t.targetId !== targetId)
    for (const [s, c] of this.casts) if (c.targetId === targetId) this.casts.delete(s)
    if (this.active === targetId) this.active = this.tabs.at(-1)?.targetId ?? ''
  }
  /** Chrome ends every session on a tab, which stays open. */
  detach(targetId: string): void {
    for (const [sessionId, id] of this.sessions) {
      if (id !== targetId) continue
      this.sessions.delete(sessionId)
      this.casts.delete(sessionId)
      this.emit('Target.detachedFromTarget', { sessionId, targetId })
    }
  }
  navigate(targetId: string, url: string, title: string): void {
    const t = this.tabs.find((x) => x.targetId === targetId) as Tab
    t.url = url
    t.title = title
    this.emit('Target.targetInfoChanged', { targetInfo: this.info(t) })
  }
  closeTab(targetId: string): void {
    this.tabs = this.tabs.filter((t) => t.targetId !== targetId)
    for (const [s, c] of this.casts) if (c.targetId === targetId) this.casts.delete(s)
    if (this.active === targetId) {
      this.active = ''
      const next = this.tabs.filter((t) => t.type === 'page').at(-1)
      if (next) this.show(next.targetId)
    }
    this.emit('Target.targetDestroyed', { targetId })
  }

  private add(url: string, title: string, type = 'page'): Tab {
    const t = { targetId: `TAB${++this.nextId}`, url, title, type }
    this.tabs.push(t)
    if (type === 'page') this.active ||= t.targetId
    return t
  }
  private info(t: Tab) {
    return { ...t, attached: false }
  }
  private emit(method: string, params: unknown, sessionId?: string): void {
    for (const s of this.sockets) s.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }))
  }

  private handle(
    ws: Socket,
    m: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string },
    again = false,
  ) {
    const params = m.params ?? {}
    if (!again) {
      this.calls.push({ method: m.method, params, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })
      if (this.holding.has(m.method)) return void this.held.push(() => this.handle(ws, m, true))
    }
    const reply = (result: unknown) => void ws.send(JSON.stringify({ id: m.id, result, sessionId: m.sessionId }))
    const fail = (message: string) =>
      void ws.send(JSON.stringify({ id: m.id, error: { code: -32000, message }, sessionId: m.sessionId }))
    if (this.hang.has(m.method)) return
    const left = this.hangAfter.get(m.method)
    if (left !== undefined) {
      if (left <= 0) return
      this.hangAfter.set(m.method, left - 1)
    }
    const target = m.sessionId ? this.sessions.get(m.sessionId) : undefined
    if (m.sessionId && !target) return fail('Session with given id not found')
    const known = (id: unknown) => this.tabs.some((t) => t.targetId === id)
    if (target && this.dies.get(target) === m.method) {
      this.dies.delete(target)
      this.emit('Target.detachedFromTarget', { sessionId: m.sessionId, targetId: target })
      return this.closeTab(target)
    }
    switch (m.method) {
      case 'Target.setDiscoverTargets':
        for (const t of this.tabs) this.emit('Target.targetCreated', { targetInfo: this.info(t) })
        return reply({})
      case 'Target.getTargets': {
        const asked = (params.filter as Array<{ type?: string }> | undefined)?.map((f) => f.type)
        const strip = asked?.includes('tab')
          ? this.tabs
              .filter((t) => t.type === 'page')
              .map((t) => ({
                ...this.info(t),
                targetId: `STRIP-${t.targetId}`,
                type: 'tab',
                embedderData: { tabActive: t.targetId === this.active },
              }))
          : []
        return reply({ targetInfos: [...this.tabs.map((t) => this.info(t)), ...strip] })
      }
      case 'Target.setAutoAttach': {
        const page = this.tabs.find((t) => `STRIP-${t.targetId}` === target)
        if (!page) return fail('not a tab')
        this.emit(
          'Target.attachedToTarget',
          { sessionId: `CHILD${++this.nextSession}`, targetInfo: this.info(page) },
          m.sessionId,
        )
        return reply({})
      }
      case 'Target.attachToTarget': {
        const strip = String(params.targetId)
        if (strip.startsWith('STRIP-') && known(strip.slice(6))) {
          const sessionId = `S${++this.nextSession}`
          this.sessions.set(sessionId, strip)
          return reply({ sessionId })
        }
        if (!known(params.targetId)) return fail('No target with given id found')
        const refusals = this.refuse.get(String(params.targetId)) ?? 0
        if (refusals > 0 || this.refuseAll) {
          this.refuse.set(String(params.targetId), refusals - 1)
          return fail('No target with given id found')
        }
        const sessionId = `S${++this.nextSession}`
        this.sessions.set(sessionId, String(params.targetId))
        return reply({ sessionId })
      }
      case 'Target.detachFromTarget':
        this.casts.delete(String(params.sessionId))
        this.sessions.delete(String(params.sessionId))
        return reply({})
      case 'Target.createTarget': {
        const id = this.openTab(String(params.url))
        return reply({ targetId: id })
      }
      case 'Target.activateTarget':
        if (!known(params.targetId)) return fail('No target with given id found')
        this.show(String(params.targetId))
        return reply({})
      case 'Target.closeTarget':
        if (!known(params.targetId)) return fail('No target with given id found')
        this.closeTab(String(params.targetId))
        return reply({ success: true })
      case 'Page.enable':
      case 'Emulation.setFocusEmulationEnabled':
        return reply({})
      case 'Page.startScreencast':
        if (this.diesStarting.delete(target as string)) {
          this.closeTab(target as string)
          return reply({})
        }
        this.casts.set(m.sessionId as string, { targetId: target as string, on: true, params, unacked: 0 })
        reply({})
        return this.emit('Page.screencastVisibilityChanged', { visible: target === this.active }, m.sessionId)
      case 'Page.stopScreencast': {
        const c = this.casts.get(m.sessionId as string)
        if (c) c.on = false
        return reply({})
      }
      case 'Page.screencastFrameAck': {
        const c = this.casts.get(m.sessionId as string)
        if (c && c.unacked > 0) c.unacked--
        return reply({})
      }
      case 'Page.getNavigationHistory':
        return reply(this.history)
      case 'Page.navigateToHistoryEntry': {
        const at = this.history.entries.findIndex((e) => e.id === params.entryId)
        if (at >= 0) this.history.currentIndex = at
        return reply({})
      }
      case 'Page.navigate':
      case 'Page.reload':
      case 'Input.dispatchMouseEvent':
      case 'Input.dispatchKeyEvent':
      case 'Input.insertText':
        return reply({})
      case 'Storage.setCookies': {
        const list = (params.cookies ?? []) as Array<Record<string, unknown>>
        if (this.refuseCookie !== null && list.some((c) => c.name === this.refuseCookie))
          return fail('Invalid cookie fields')
        this.cookies.push(...list)
        return reply({})
      }
      case 'Browser.close':
        reply({})
        return this.onBrowserClose?.()
      default:
        return fail(`'${m.method}' wasn't found`)
    }
  }
}
