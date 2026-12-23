// Main's first start with nobody at the pane, through MainSupervisor (main.ts + first-start.ts): a fake pane that plays the real
// Claude Code 2.1.322 first-start screens (apps/desktop/Tests/Fixtures/real-first-start-2.1.322) and moves its cursor on the keys
// it gets, a fake clock, and the one-line state the Windows tray reads (main-state.ts).
import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import type {
  MainLaunchConfig,
  MainStatus,
  PtyDialogKey,
  PtyExit,
  PtyHost,
  PtyLaunch,
  PtySendResult,
} from '@talos-app/protocol'
import { MainSupervisor } from '../../src/supervisor/main.ts'
import { type MainStateExtras, mainStateText } from '../../src/supervisor/main-state.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'

const FIX = new URL('../../../desktop/Tests/Fixtures/', import.meta.url)
const capture = (name: string, dir = 'real-first-start-2.1.322') =>
  readFileSync(new URL(`${dir}/${name}.txt`, FIX), 'utf8').split('\n')
const AGENT = '/home/talos/talos-agent'

const children: Array<ReturnType<typeof Bun.spawn>> = []
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL')
})

/** SYNTHETIC: the cursor moved one option row, as Claude Code redraws it (nothing else on the screen changes). */
function moveCursor(rows: string[], key: 'Up' | 'Down'): string[] {
  const h = rows.findIndex((r) => /^\s*❯ /.test(r))
  const col = (rows[h] as string).indexOf('❯')
  const step = key === 'Down' ? 1 : -1
  let to = h + step
  while (to >= 0 && to < rows.length && (rows[to] as string).trim() === '') to += step
  const out = [...rows]
  const at = (r: string, c: string) => `${r.slice(0, col)}${c}${r.slice(col + 1)}`
  out[h] = at(out[h] as string, ' ')
  out[to] = at(out[to] as string, '❯')
  return out
}
const highlighted = (rows: string[]) =>
  rows
    .find((r) => /^\s*❯ /.test(r))
    ?.replace('❯', '')
    .trim()

/** A pane playing Claude Code's first start: each screen, and what an Enter on which option leads to. */
class FirstStartPane implements PtyHost {
  readonly kind = 'tmux' as const
  rows: string[] | null
  keys: PtyDialogKey[] = []
  clients: number[] | null = []
  pid: number | null = null
  launches = 0
  /** What Enter does on the screen named, given the highlighted option: the next screen, or null to stay. */
  constructor(
    private screens: Record<string, string[]>,
    private flow: (screen: string, option: string | undefined) => string | null,
    public current: string,
  ) {
    this.rows = screens[current] ?? null
  }
  async start(_l: PtyLaunch) {
    this.launches++
    const c = Bun.spawn(['sleep', '300'], { detached: true } as never)
    children.push(c)
    this.pid = c.pid
    return c.pid
  }
  restart(l: PtyLaunch) {
    return this.start(l)
  }
  /** A Main left running by a supervisor before this one (a pid to adopt), or none. */
  adopt: number | null = null
  async attachIfRunning() {
    if (this.adopt !== null) this.pid = this.adopt
    return this.adopt
  }
  async send(): Promise<PtySendResult> {
    return 'sent'
  }
  /** Reads before a key's redraw shows (0: at once); the redraw waits that many visibleRows calls. */
  lag = 0
  private pending: { rows: string[] | null; current: string; reads: number } | null = null
  /** Keys the host's key guard refuses (nothing is sent) before it lets them through. */
  refuseNext = 0
  /** The kind each key stated (the host's key guard checks the screen is that one). */
  kinds: Array<string | undefined> = []
  async sendDialogKey(k: PtyDialogKey, kind?: string): Promise<PtySendResult> {
    this.kinds.push(kind)
    if (this.refuseNext > 0) {
      this.refuseNext--
      return 'refused'
    }
    this.keys.push(k)
    if (this.lag > 0) {
      const before = { rows: this.rows, current: this.current }
      this.applyKey(k)
      this.pending = { rows: this.rows, current: this.current, reads: this.lag }
      this.rows = before.rows
      this.current = before.current
      return 'sent'
    }
    this.applyKey(k)
    return 'sent'
  }
  private applyKey(k: PtyDialogKey) {
    if (!this.rows) return
    if (k === 'Enter') {
      const next = this.flow(this.current, highlighted(this.rows))
      if (next !== null) {
        this.current = next
        this.rows = this.screens[next] ?? null
      }
    } else this.rows = moveCursor(this.rows, k)
  }
  async visibleRows() {
    if (this.pending) {
      if (this.pending.reads-- <= 0) {
        this.rows = this.pending.rows
        this.current = this.pending.current
        this.pending = null
      }
    }
    return this.rows
  }
  async lastOutputAt() {
    return null
  }
  /** Called once per read: a test can make the second read (right before a key) differ from the first. */
  clientReads = 0
  clientsOnRead?: (n: number) => number[] | null
  async clientActivities() {
    this.clientReads++
    return this.clientsOnRead ? this.clientsOnRead(this.clientReads) : this.clients
  }
  async terminate() {}
  async close() {}
  detach() {}
  childPid() {
    return this.pid
  }
  onExit(_cb: (e: PtyExit) => void) {}
  async setMarker() {}
  async marker() {
    return null
  }
}

const READY = capture('ready-auto-notice')
const WARNING = capture('dev-channels-capture', 'real-dev-channels')
const SCREENS: Record<string, string[]> = {
  theme: capture('theme'),
  trust: capture('trust'),
  mcp: capture('mcp-consent'),
  warning: WARNING,
  ready: READY,
  login: capture('login-method'),
  api_key: capture('api-key'),
  exited: ['$ '],
  refused: capture('token-refused-401'),
  notes: capture('security-notes'),
  notlogged: capture('not-logged-in'),
}
/** Claude Code's order for a signed-in install: theme, trust, MCP consent, the warning, the box. "No, exit" exits. */
const SIGNED_IN = (screen: string, option: string | undefined) => {
  if (screen === 'theme') return 'trust'
  if (screen === 'notes') return 'trust'
  if (screen === 'trust') return option === 'Yes, I trust this folder' ? 'mcp' : 'exited'
  if (screen === 'mcp') return option === 'Use this MCP server' ? 'warning' : 'ready'
  if (screen === 'warning') return 'ready'
  return null
}

function setup(
  o: {
    approved?: boolean
    talosFolder?: boolean
    first?: string
    cfg?: Partial<MainLaunchConfig>
    notesKept?: boolean
  } = {},
) {
  const host = new FirstStartPane(SCREENS, SIGNED_IN, o.first ?? 'theme')
  let t = 1000
  const cfg: MainLaunchConfig = {
    agentDir: AGENT,
    claudePath: '/home/talos/.local/bin/claude',
    args: [
      '--plugin-dir',
      '/home/talos/talos-app/plugins/talos-app-mod',
      '--dangerously-load-development-channels',
      'server:talos-app',
    ],
    env: {},
    host: 'tmux',
    autoRestart: true,
    autoConfirmRestart: true,
    startOnLaunch: true,
    session: { id: null, previousIds: [] },
    ...o.cfg,
  }
  const audit: Array<{ e: string; f?: Record<string, string> }> = []
  const told: string[] = []
  const notes: string[][] = []
  let state = ''
  let status: MainStatus | undefined
  const sup = new MainSupervisor({
    host,
    identity: systemIdentity,
    session: 'agent',
    config: () => cfg,
    saveSessionId: () => {},
    loginEnv: () => ({ PATH: '/usr/bin:/bin', HOME: '/home/talos' }),
    resolveClaude: (p) => p,
    isDir: (p) => p === AGENT,
    newSessionId: () => '11111111-2222-3333-4444-555555555555',
    now: () => t,
    wallMs: () => t * 1000,
    random: () => 0,
    publish: (s: MainStatus, x?: MainStateExtras) => {
      status = s
      state = mainStateText(s, x)
    },
    audit: (e, f) => audit.push({ e, f }),
    tell: (e) => told.push((e as { kind: string }).kind),
    readBridgeStatus: () => undefined,
    sessionSaved: () => false,
    conversationEmpty: () => false,
    mcpLogReason: () => null,
    firstStart: { approved: () => o.approved ?? true, talosFolder: () => o.talosFolder ?? true },
    notesShown: (text) => {
      notes.push(text)
      return o.notesKept ?? true
    },
  })
  return {
    host,
    sup,
    audit,
    told,
    notes,
    state: () => state,
    status: () => status as MainStatus,
    advance: async (s: number) => {
      t += s
      await sup.tick()
    },
  }
}

describe('Main’s first start with nobody at the pane', () => {
  it('theme, trust, MCP consent and the warning are answered, one key a tick, and Main comes up', async () => {
    const x = setup()
    await x.sup.start()
    for (let i = 0; i < 30 && x.host.current !== 'ready'; i++) await x.advance(1)
    expect(x.host.current).toBe('ready')
    // theme: Enter; trust: Down, Enter; MCP: Up, Up, Enter; the warning: Enter
    expect(x.host.keys).toEqual(['Enter', 'Down', 'Enter', 'Up', 'Up', 'Enter', 'Enter'])
    // each key stated the screen it was for (Fable R4-4)
    expect(x.host.kinds).toEqual([
      'theme',
      'trust',
      'trust',
      'mcp_consent',
      'mcp_consent',
      'mcp_consent',
      'dev_channels',
    ])
    expect(x.audit.filter((a) => a.e === 'first_start_key').map((a) => a.f?.kind)).toEqual([
      'theme',
      'trust',
      'trust',
      'mcp_consent',
      'mcp_consent',
      'mcp_consent',
      'dev_channels',
    ])
    await x.advance(15)
    expect(x.status().phase).toBe('running')
    expect(x.state()).toBe('main=running\n')
  })
  it('a folder without .talos-version is never trusted', async () => {
    const x = setup({ talosFolder: false, first: 'trust' })
    await x.sup.start()
    for (let i = 0; i < 5; i++) await x.advance(1)
    expect(x.host.keys).toEqual([])
    expect(x.state()).toBe('main=waiting:trust\n')
  })
  it('the sign-in screen is never answered: main=signin', async () => {
    const x = setup({ first: 'login' })
    await x.sup.start()
    for (let i = 0; i < 5; i++) await x.advance(1)
    expect(x.host.keys).toEqual([])
    expect(x.state()).toBe('main=signin\n')
    // said once in the log, however many ticks it stays
    expect(x.audit.filter((a) => a.e === 'first_start_signin')).toHaveLength(1)
  })
})
