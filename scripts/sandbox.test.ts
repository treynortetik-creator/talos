// `pnpm sandbox`, run through the real script: a whole sandbox (the built relay, the real supervisor on its own tmux server,
// the real bridge behind the fake claude, an enrolled phone) is started, driven and taken down again. Nothing here is a
// double of the product; only Claude Code itself is the fake. Needs tmux and bun, like the supervisor's own tmux tests.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { refusal, rulesText } from './agent-text-check.ts'

const script = fileURLToPath(new URL('../e2e/sandbox.ts', import.meta.url))
const have = (tool: string) =>
  spawnSync(tool, [tool === 'tmux' ? '-V' : '--version'], { encoding: 'utf8' }).status === 0
// The whole-sandbox run takes about half a minute, so it is not part of the default test run: `pnpm test:sandbox` turns it on.
const wanted = process.env.TALOS_SANDBOX_E2E === '1'
const canRun = wanted && have('tmux') && have('bun')

// A short base: the sandbox's Talos home holds a unix socket, and those paths have a length limit.
const base = realpathSync(mkdtempSync('/tmp/tsbx-'))
// What a thread session or an installed Talos would leave in the environment of whoever runs the command. A sandbox that
// let any of it through would be refused by the CLI's thread-session gate, or would write into the home named here.
const poisoned = join(base, 'not-the-sandbox-home')
const env = {
  ...process.env,
  TALOS_SANDBOX_BASE: base,
  TALOS_APP_HOME: poisoned,
  TALOS_APP_BRIDGE: '1',
  TALOS_APP_WORKER_THREAD: 'general',
  TALOS_APP_WORKER_NONCE: 'x',
  TALOS_SESSION_ROLE: 'worker',
}

// biome-ignore lint/suspicious/noExplicitAny: the command's JSON answers, read field by field in the assertions
type Json = Record<string, any>
type Out = { code: number | null; json: Json; err: string }
const sandbox = (...args: string[]): Out => {
  const r = spawnSync(
    'node',
    ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', script, ...args],
    { encoding: 'utf8', env, timeout: 150_000 },
  )
  let json: Json = {}
  try {
    json = JSON.parse(r.stdout)
  } catch {
    // a usage error prints no JSON
  }
  return { code: r.status, json, err: r.stderr }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterAll(() => {
  if (canRun) sandbox('down', '--all')
  rmSync(base, { recursive: true, force: true })
})

describe.skipIf(!canRun)('a sandbox with the fake claude, end to end', () => {
  let id = ''
  let up: Out
  const drive = (action: string, ...args: string[]) => sandbox('drive', id, action, ...args)

  beforeAll(() => {
    up = sandbox('up', '--fake-claude')
    id = up.json.id ?? ''
  }, 180_000)

  it('up starts a relay, the supervisor with Main and its bridge, and an enrolled phone, all inside its own root', () => {
    expect(up.code, up.err + JSON.stringify(up.json)).toBe(0)
    expect(id).toMatch(/^[0-9a-f]{8}$/)
    const s = up.json
    expect(s.root).toBe(join(base, `talos-sandbox-${id}`))
    expect(s.relay).toMatchObject({ alive: true, healthy: true })
    expect(s.supervisor.alive).toBe(true)
    expect(s.supervisor.status).toMatchObject({ phase: 'running', bridgeLive: true })
    expect(s.main).toMatchObject({ alive: true, ready: true })
    expect(s.bridge).toMatchObject({ mode: 'live', relay_connected: true })
    expect(s.phone.enrolled).toBe(true)
    // its own Talos home, its own tmux server, never the names an installed Talos uses
    expect(s.home).toBe(join(s.root, 'home'))
    expect(s.tmux.socket).toBe(`talos-sandbox-${id}`)
    expect(existsSync(poisoned)).toBe(false)
    const mcp = JSON.parse(readFileSync(join(s.agent_dir, '.mcp.json'), 'utf8'))
    expect(mcp.mcpServers['talos-app'].env).toMatchObject({ TALOS_APP_HOME: s.home, HOME: join(s.root, 'userhome') })
    const sup = JSON.parse(readFileSync(join(s.home, 'supervisor.json'), 'utf8'))
    expect(sup.env.TELEGRAM_STATE_DIR.startsWith(s.root)).toBe(true)
    expect(sup.env.IMESSAGE_STATE_DIR.startsWith(s.root)).toBe(true)
    expect(sup.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
    // the sandbox runs claude in panes: a config with sdk_default would start Main on the SDK, and the bridge would be held twice
    expect(JSON.parse(readFileSync(join(s.home, 'config.json'), 'utf8')).sdk_default).toBeUndefined()
  }, 120_000)

  it('a message sent as the phone reaches the agent and its reply comes back', () => {
    const r = drive('send', '--thread', 'general', '--text', 'hello from the test')
    expect(r.code, JSON.stringify(r.json)).toBe(0)
    expect(r.json).toMatchObject({ ok: true, relay_acked: true, errors: [] })
    expect(r.json.reply).toMatchObject({ author: 'agent', thread_id: 'general', text: 'ack: hello from the test' })
    const h = drive('history', '--thread', 'general')
    expect(h.json.messages.map((m: { text: string }) => m.text)).toEqual(
      expect.arrayContaining(['hello from the test', 'ack: hello from the test']),
    )
  }, 120_000)

  it('a reply that arrived while the phone was away is caught up, and is not taken for the answer to a later message', () => {
    expect(drive('send', '--text', '!slow 1500 late', '--wait', 'false').json).toMatchObject({
      relay_acked: true,
      reply: null,
    })
    spawnSync('sleep', ['3']) // the late reply lands while no phone is connected
    const quiet = drive('send', '--text', '!silent', '--timeout_s', '3')
    expect(quiet.code).toBe(1)
    expect(quiet.json).toMatchObject({
      ok: false,
      relay_acked: true,
      reply: null,
      replies: [],
      timed_out_after_ms: 3000,
    })
    const seen = drive('catchup', '--from_seq', '1').json.frames
    expect(seen.filter((f: Json) => f.type === 'reply').map((f: Json) => f.message.text)).toContain('ack: late')
  }, 120_000)

  it('a backlog longer than one catch-up page (200 frames) is read in full, and the next visit has nothing left', () => {
    // count the fake's own replies in its log: waiting with a phone visit (history, send) would read the backlog itself
    const replies = () =>
      (drive('log', '--which', 'claude', '--lines', '5000').json.lines as string[]).filter((l) =>
        l.includes('"event":"reply"'),
      ).length
    drive('catchup') // the phone's cursor at the end of everything so far
    const before = replies()
    expect(drive('send', '--text', '!burst 200', '--wait', 'false').json.relay_acked).toBe(true)
    expect(drive('send', '--text', '!burst 120', '--wait', 'false').json.relay_acked).toBe(true)
    for (let i = 0; i < 60 && replies() < before + 320; i++) spawnSync('sleep', ['1'])
    expect(replies()).toBeGreaterThanOrEqual(before + 320)
    const first = drive('catchup').json
    const bursts = first.frames.filter((f: Json) => f.type === 'reply' && /^burst \d+\/120$/.test(f.message.text))
    expect(first.pages, 'more than one page was asked for').toBeGreaterThan(1)
    expect(bursts).toHaveLength(120) // the whole second burst, though it sits past the first page
    const again = drive('catchup').json.frames.filter((f: Json) => f.type === 'reply' && /^burst /.test(f.message.text))
    expect(again).toEqual([])
  }, 180_000)

  it('a card is listed and answered; a second tap on the same card is refused', () => {
    expect(drive('send', '--text', '!card Ship it?').json.reply.text).toMatch(/^card: card c_/)
    const cards = drive('cards').json.cards
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ title: 'Ship it?', state: 'pending' })
    const r = drive('card-answer', '--card', cards[0].id, '--action', 'primary', '--times', '2')
    expect(r.json.update).toMatchObject({ state: 'done', result: { ok: true } })
    expect(r.json.errors.map((e: { code: string }) => e.code)).toEqual(['card_not_pending'])
    expect(drive('cards').json.count).toBe(0)
  }, 120_000)

  it('with the relay down a send fails loudly; back up, the Mac reconnects and answers again', () => {
    expect(drive('offline').json).toMatchObject({ ok: true, relay_running: false })
    const lost = drive('send', '--text', 'into the void')
    expect(lost.code).toBe(1)
    expect(lost.json.error.code).toBe('relay_unreachable')
    expect(drive('online').json).toMatchObject({ ok: true, relay_healthy: true, bridge_reconnected: true })
    expect(drive('send', '--text', 'back again').json.reply.text).toBe('ack: back again')
  }, 120_000)

  it('down stops every process it started, removes the socket and the root, and leaves nothing behind', () => {
    const s = sandbox('status', id).json
    const pids = [s.relay.pid, s.supervisor.pid, s.main.pane_pid, s.bridge.pid] as number[]
    for (const pid of pids) expect(alive(pid), `pid ${pid} before down`).toBe(true)
    const socket = join('/tmp', `tmux-${process.getuid?.()}`, s.tmux.socket)
    expect(existsSync(socket)).toBe(true)
    const d = sandbox('down', id)
    expect(d.code, JSON.stringify(d.json)).toBe(0)
    expect(d.json).toMatchObject({ removed: true, leftovers: [] })
    expect(d.json.stopped).toEqual(expect.arrayContaining(['supervisor', 'main', 'bridge', 'tmux', 'relay']))
    for (const pid of pids) expect(alive(pid), `pid ${pid} after down`).toBe(false)
    expect(existsSync(socket)).toBe(false)
    expect(existsSync(s.root)).toBe(false)
    // no process anywhere still names the sandbox's folders
    const ps = spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout
    expect(ps.split('\n').filter((l) => l.includes(`talos-sandbox-${id}`))).toEqual([])
    expect(sandbox('down', id).code).toBe(1)
    expect(sandbox('list').json.sandboxes).toEqual([])
  }, 120_000)
})

it('the agent text check refuses a real Talos home', () => {
  const real = { root: '/tmp/x/talos-sandbox-0a1b2c3d', home: '/home/alex/.config/talos', agentDir: '/home/alex/agent' }
  const rest = { relayOrigin: 'http://localhost:1', mcp: {}, bridgeEnv: '', supervisor: {}, settings: {} }
  expect(refusal({ ...real, ...rest })).toBe('a Talos home outside the sandbox')
})

it('the agent text check passes on every rules file a commit ships', () => {
  const sent = rulesText(fileURLToPath(new URL('..', import.meta.url)))
  expect(sent).toContain('# Talos defaults')
  expect(sent).toContain('# Talos memory')
})
