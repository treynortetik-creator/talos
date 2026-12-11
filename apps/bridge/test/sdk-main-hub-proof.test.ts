// Main's SDK ask through a REAL live bridge (#236): a `perm` line with `sdk: true` and no thread_id is Main's, proven by the supervisor's own
// process, main.runtime = sdk, Main's nonce and the settings check. Everything else stays refused, and a thread's own proof is untouched.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { processStartTime } from '../src/proc-identity.ts'
import { MAIN_ASK_KEY } from '../src/sdk-thread/main-ask-proof.ts'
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
  h = await startHarness({ config: ((c: Record<string, unknown>) => ({ ...c, permission_relay: true })) as never })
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
  // the live record the running host writes (the hub never reads the owner's config for what runs)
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

  test('the Mac helper (lock holder, not the pid in workers.json) proves Main', async () => {
    const x = await start({ supervisorPid: process.ppid, lockPid: process.pid })
    rawCall(x.home, mainLine())
    await eventually(() => expect(cards(x)).toHaveLength(1))
  })

  test.each([
    ['an unrelated lock holder', { supervisorPid: process.ppid, lockPid: process.ppid }],
    ['no lock and a foreign recorded pid', { supervisorPid: process.ppid }],
  ])('%s: the caller is refused not_owner', async (_n, world) => {
    const x = await start(world)
    expect(await rawCall(x.home, mainLine()).result).toMatchObject({ decision: 'none', reason: 'not_owner' })
    expect(cards(x)).toHaveLength(0)
  })

  test('a lock whose start token is stale does not prove the caller', async () => {
    const x = await start({ supervisorPid: process.ppid })
    writeFileSync(join(x.home, 'supervisor.lock'), JSON.stringify({ pid: process.pid, start: 'not-the-start' }))
    expect(await rawCall(x.home, mainLine()).result).toMatchObject({ reason: 'not_owner' })
  })

  test('a pid planted in supervisor.lock by a process that does not hold the lock is refused (not_owner)', async () => {
    // The lock is a plain file: a forger writes its own pid and real start token. That this is refused rests on the guard keeping
    // sessions from writing the file (guards.test.ts); here the lock names a live process that is not the caller.
    const x = await start({ supervisorPid: process.ppid, lockPid: process.ppid })
    expect(await rawCall(x.home, mainLine()).result).toMatchObject({ reason: 'not_owner' })
  })

  test('a live lock holder proves Main with a stale workers.json (the Mac app may not keep it fresh)', async () => {
    const x = await start({ supervisorPid: process.ppid, lockPid: process.pid, heartbeat: new Date(0).toISOString() })
    rawCall(x.home, mainLine())
    await eventually(() => expect(cards(x)).toHaveLength(1))
  })

  test('a live lock holder proves Main with no workers.json at all (host direct never writes one)', async () => {
    const x = await start({ lockPid: process.pid })
    unlinkSync(join(x.home, 'workers.json'))
    rawCall(x.home, mainLine())
    await eventually(() => expect(cards(x)).toHaveLength(1))
  })

  test('no workers.json and no live lock holder is still worker_unavailable', async () => {
    const x = await start({ lockPid: process.ppid })
    unlinkSync(join(x.home, 'workers.json'))
    expect(await rawCall(x.home, mainLine()).result).toMatchObject({ reason: 'worker_unavailable' })
  })

  test('a live lock holder with a wrong nonce is still refused (not_owner)', async () => {
    const x = await start({ lockPid: process.pid, heartbeat: new Date(0).toISOString() })
    expect(await rawCall(x.home, mainLine({ nonce: 'f'.repeat(30) })).result).toMatchObject({ reason: 'not_owner' })
    expect(cards(x)).toHaveLength(0)
  })

  test('a caller that does not hold the lock still needs a fresh workers.json (worker_unavailable)', async () => {
    const x = await start({ lockPid: process.ppid, heartbeat: new Date(0).toISOString() })
    expect(await rawCall(x.home, mainLine()).result).toMatchObject({ reason: 'worker_unavailable' })
  })

  test("a thread session's pid cannot pass as Main (the lock names another process)", async () => {
    const x = await start({ supervisorPid: process.ppid, lockPid: process.ppid })
    mkdirSync(join(x.home, 'workers', 'sdk1'), { recursive: true })
    writeFileSync(join(x.home, 'workers', 'sdk1', 'nonce'), 'worker-nonce-0123456789abcdef01')
    const r = await rawCall(x.home, mainLine({ nonce: 'worker-nonce-0123456789abcdef01' })).result
    expect(r).toMatchObject({ decision: 'none', reason: 'not_owner' })
  })

  test('the config now says cli while the SDK host still runs: the ask still gets its card', async () => {
    const x = await start({ runtime: 'cli' })
    rawCall(x.home, mainLine())
    await eventually(() => expect(cards(x)).toHaveLength(1))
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
    const r = await rawCall(x.home, mainLine({ thread_id: 'sdk1' })).result
    expect(r).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })
})

describe('a settings refusal for Main tells the owner', () => {
  const lines = (x: Harness) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'reply')
      .map((f) => (f.frame as unknown as { message: { author: string; text: string; thread_id: string } }).message)
      .filter((m) => m.author === 'system')

  test('no settings record: refused, and ONE line in the default thread, in Main words', async () => {
    const x = await start({ check: false })
    expect(await rawCall(x.home, mainLine({ id: 'm-a' })).result).toMatchObject({
      decision: 'none',
      reason: 'project_settings',
    })
    expect(await rawCall(x.home, mainLine({ id: 'm-b' })).result).toMatchObject({ reason: 'project_settings' })
    await eventually(() => expect(lines(x)).toHaveLength(1))
    const line = lines(x)[0]
    expect(line?.thread_id).toBe(x.bridge.ctx.config.config.default_thread)
    expect(line?.text).toContain("Main's session")
    expect(line?.text).not.toContain("This thread's session")
    expect(line?.text).toContain("Main's settings folders could not be read when it started")
    expect(line?.text).not.toContain('before its folder check existed')
    expect(line?.text.split('restart Main')).toHaveLength(2) // said once
  })
})
