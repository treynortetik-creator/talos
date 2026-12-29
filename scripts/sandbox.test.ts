// `pnpm sandbox`, run through the real script: a whole sandbox (the built relay, the real supervisor on its own tmux server,
// the real bridge behind the fake claude, an enrolled phone) is started, driven and taken down again. Nothing here is a
// double of the product; only Claude Code itself is the fake. Needs tmux and bun, like the supervisor's own tmux tests.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { refusal } from './agent-text-check.ts'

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

afterAll(() => {
  if (canRun) sandbox('down', '--all')
  rmSync(base, { recursive: true, force: true })
})

// skip: Opt in to starting a real relay and supervisor with TALOS_SANDBOX_E2E.
describe.skipIf(!canRun)('a sandbox with the fake claude, end to end', () => {
  let id = ''
  let up: Out
  const drive = (action: string, ...args: string[]) => sandbox('drive', id, action, ...args)

  beforeAll(() => {
    up = sandbox('up', '--fake-claude')
    id = up.json.id ?? ''
  }, scaled(180_000))

  it(
    'up starts a relay, the supervisor with Main and its bridge, and an enrolled phone, all inside its own root',
    () => {
      expect(up.code, up.err + JSON.stringify(up.json)).toBe(0)
      const s = up.json
      expect(s.root).toBe(join(base, `talos-sandbox-${id}`))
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
    },
    scaled(120_000),
  )

  it(
    'a message sent as the phone reaches the agent and its reply comes back',
    () => {
      const r = drive('send', '--thread', 'general', '--text', 'hello from the test')
      expect(r.code, JSON.stringify(r.json)).toBe(0)
      expect(r.json.reply).toMatchObject({ author: 'agent', thread_id: 'general', text: 'ack: hello from the test' })
    },
    scaled(120_000),
  )

  it(
    'a card is listed and answered; a second tap on the same card is refused',
    () => {
      expect(drive('send', '--text', '!card Ship it?').code).toBe(0)
      const cards = drive('cards').json.cards
      expect(cards[0]).toMatchObject({ title: 'Ship it?', state: 'pending' })
      const r = drive('card-answer', '--card', cards[0].id, '--action', 'primary', '--times', '2')
      expect(r.json.update).toMatchObject({ state: 'done', result: { ok: true } })
      expect(r.json.errors.map((e: { code: string }) => e.code)).toEqual(['card_not_pending'])
    },
    scaled(120_000),
  )

  it(
    'with the relay down a send fails loudly; back up, the Mac reconnects and answers again',
    () => {
      expect(drive('offline').json).toMatchObject({ ok: true, relay_running: false })
      const lost = drive('send', '--text', 'into the void')
      expect(lost.code).toBe(1)
      expect(lost.json.error.code).toBe('relay_unreachable')
      expect(drive('online').json).toMatchObject({ ok: true, relay_healthy: true, bridge_reconnected: true })
      expect(drive('send', '--text', 'back again').json.reply.text).toBe('ack: back again')
    },
    scaled(120_000),
  )
})

it('the agent text check refuses a real Talos home', () => {
  const real = { root: '/tmp/x/talos-sandbox-0a1b2c3d', home: '/home/alex/.config/talos', agentDir: '/home/alex/agent' }
  const rest = { relayOrigin: 'http://localhost:1', mcp: {}, bridgeEnv: '', supervisor: {}, settings: {} }
  expect(refusal({ ...real, ...rest })).toBe('a Talos home outside the sandbox')
})
