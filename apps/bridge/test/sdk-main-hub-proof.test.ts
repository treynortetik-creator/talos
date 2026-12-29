// Main's SDK ask through a REAL live bridge (#236): proven by the supervisor's own process, Main's nonce and the settings check; all else refused.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { processStartTime } from '../src/proc-identity.ts'
import { MAIN_ASK_KEY } from '../src/sdk-thread/main-ask-proof.ts'
import { sessionSettingsFolders } from '../src/worker/project-settings.ts'
import { eventually, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))
const NONCE = 'main-nonce-0123456789abcdef0123'
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

let h: Harness | undefined
const socks: { destroy(): void }[] = []
afterEach(async () => {
  for (const s of socks.splice(0)) s.destroy()
  await h?.stop()
  h = undefined
})

async function start(
  o: {
    runtime?: 'sdk' | 'cli'
    supervisorPid?: number
    lockPid?: number | null
    heartbeat?: string
    nonce?: boolean
    check?: boolean
    threads?: Record<string, unknown>
  } = {},
) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: true,
      threads: [
        ...c.threads,
        { ...(c.threads[0] as object), id: 'sdk1', name: 'sdk1', session: 'dedicated', runtime: 'sdk' },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  writeFileSync(
    join(h.home, 'supervisor.json'),
    JSON.stringify({ agent_dir: h.home, main: { runtime: o.runtime ?? 'sdk' }, session: { id: SESSION } }),
  )
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: o.supervisorPid ?? process.pid,
        heartbeat_at: o.heartbeat ?? new Date().toISOString(),
        workers_supported: true,
      },
      threads: o.threads ?? {},
    }),
  )
  if (o.lockPid !== undefined && o.lockPid !== null)
    writeFileSync(
      join(h.home, 'supervisor.lock'),
      JSON.stringify({ pid: o.lockPid, start: processStartTime(o.lockPid) }),
    )
  const dir = join(h.home, 'workers', MAIN_ASK_KEY)
  mkdirSync(dir, { recursive: true })
  if (o.nonce !== false)
    writeFileSync(join(dir, 'live.json'), JSON.stringify({ v: 1, nonce: NONCE, child: process.pid }))
  if (o.check !== false)
    writeFileSync(
      join(dir, 'project-check.json'),
      JSON.stringify({ v: 1, folders: [{ folder: realpathSync(h.home), agent_folder: true }] }),
    )
  return h
}

type Answer = Record<string, unknown> & { t: string; id: string; decision: string }
function rawCall(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  socks.push(sock)
  sock.setEncoding('utf8')
  let buf = ''
  let settle: (a: Answer | null) => void = () => {}
  const result = new Promise<Answer | null>((r) => {
    settle = r
  })
  sock.on('data', (d: string) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl >= 0) settle(JSON.parse(buf.slice(0, nl)) as Answer)
  })
  sock.on('close', () => settle(null))
  sock.on('error', () => settle(null))
  sock.on('connect', () => sock.write(`${JSON.stringify(line)}\n`))
  return { result }
}

const mainLine = (extra: Record<string, unknown> = {}) => ({
  t: 'perm',
  id: 'main-1',
  nonce: NONCE,
  sdk: true,
  tool_name: 'Bash',
  tool_input: { command: 'git status' },
  ...extra,
})
const cards = (x: Harness) =>
  x.relay.frames
    .filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
    )
    .map((f) => (f.frame as { card: CardT }).card)

describe("the hub: Main's SDK ask", () => {
  test.each([
    ['no workers', {}],
    ['an unreadable worker entry', { trip: { state: 'unknown' } }],
  ])(
    'a proven Main ask with %s becomes a card in the default thread and the owner can allow it',
    async (_name, threads) => {
      const x = await start({ threads })
      const c = rawCall(x.home, mainLine())
      await eventually(() => expect(cards(x).length).toBe(1))
      const card = cards(x)[0] as CardT
      expect(card.thread_id).toBe(x.bridge.ctx.config.config.default_thread)
      await x.app.resolveCard(card, 'primary', card.payload_hash)
      expect(await c.result).toMatchObject({ decision: 'allow' })
    },
  )

  test.each([
    [
      'an expired supervisor heartbeat with the live record still present',
      { heartbeat: new Date(0).toISOString() },
      {},
    ],
    ['a wrong nonce', {}, { nonce: 'f'.repeat(30) }],
    ['no nonce', {}, { nonce: undefined }],
    ['a caller that is not the supervisor process', { supervisorPid: process.ppid }, {}],
    ['no live record for Main (the host is not running)', { nonce: false }, {}],
    ['a thread-less line without `sdk` (a hook with no proof)', {}, { sdk: undefined }],
  ])('%s: answered none, no card', async (_n, world, over) => {
    const x = await start(world)
    const r = await rawCall(x.home, mainLine(over)).result
    expect(r).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })

  test('a pid planted in supervisor.lock by a process that does not hold the lock is refused (not_owner)', async () => {
    // The lock is a plain file: a forger writes its own pid and real start token. That this is refused rests on the guard keeping
    // sessions from writing the file (guards.test.ts); here the lock names a live process that is not the caller.
    const x = await start({ supervisorPid: process.ppid, lockPid: process.ppid })
    expect(await rawCall(x.home, mainLine()).result).toMatchObject({ reason: 'not_owner' })
  })

  test("a worker thread's nonce does not prove Main", async () => {
    const x = await start()
    mkdirSync(join(x.home, 'workers', 'sdk1'), { recursive: true })
    writeFileSync(join(x.home, 'workers', 'sdk1', 'nonce'), 'worker-nonce-0123456789abcdef01')
    const r = await rawCall(x.home, mainLine({ nonce: 'worker-nonce-0123456789abcdef01' })).result
    expect(r).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })

  test("Main's nonce does not prove a thread", async () => {
    const x = await start()
    const child = Bun.spawn(['sleep', '300'], { detached: true })
    socks.push({ destroy: () => child.kill() })
    const sdk = {
      runtime: 'sdk',
      state: 'busy',
      tmux: 't-sdk1',
      cwd: x.home,
      error: null,
      session_id: SESSION,
      pane_pid: child.pid,
    }
    writeFileSync(
      join(x.home, 'sdk-workers.json'),
      JSON.stringify({ v: 1, threads: { sdk1: { ...sdk, pane_start: processStartTime(child.pid) } } }),
    )
    mkdirSync(join(x.home, 'workers', 'sdk1'), { recursive: true })
    writeFileSync(join(x.home, 'workers', 'sdk1', 'nonce'), 'worker-nonce-0123456789abcdef01')
    const folders = sessionSettingsFolders(x.home, join(x.home, 'agent'))
    writeFileSync(join(x.home, 'workers', 'sdk1', 'project-check.json'), JSON.stringify({ v: 1, ...folders }))
    const r = await rawCall(x.home, mainLine({ thread_id: 'sdk1' })).result
    expect(r).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })
})
