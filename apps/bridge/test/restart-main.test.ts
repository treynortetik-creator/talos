import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentRequestFile, MAIN_RESTART_CHECK_FILE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { buildGuardConfig, guardDecision } from '../src/guards/rules.ts'
import { openHistory } from '../src/history-store.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { readRestartCheck } from '../src/restart-main.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const NONCE = 'test-nonce-0123456789abcdef'
const harnesses: Harness[] = []
const bridges: Bridge[] = []
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.stop().catch(() => {})
  for (const h of harnesses.splice(0)) await h.stop().catch(() => {})
})

const thread = (id: string, name: string, session?: 'dedicated') => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  mirror: true,
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...(session ? { session } : {}),
})
const withThreads = ((c: Record<string, unknown> & { threads: unknown[] }) => ({
  ...c,
  threads: [...c.threads, thread('trip', 'Trip', 'dedicated'), thread('notes', 'Notes')],
  dedicated: { enabled: true },
})) as never

function writeWorkers(home: string, paneGroup: number) {
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: {
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: paneGroup,
          cwd: home,
          restarts: [],
          error: null,
          state: 'live',
        },
      },
    }),
  )
}

async function lead(home: string, relayUrl: string): Promise<Bridge> {
  const b = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: home,
      TALOS_APP_RELAY_URL: relayUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  bridges.push(b)
  return b
}

/** Main's live bridge with its hub, and the Trip thread's lead connected to it. */
async function desk(home?: string, stage: (name: string) => void = () => {}) {
  const hub = await startHarness({ config: withThreads, stage, ...(home ? { home } : {}) })
  harnesses.push(hub)
  stage('Main bridge up')
  await waitFor(() => existsSync(join(hub.home, 'run', 'hub.sock')))
  stage('hub socket')
  const group = pgidOf(process.pid)
  // `ps` answers undefined when it is slow (3 s cap): never write that as a pane group, the hub would refuse the lead for good
  if (group === undefined) throw new Error('could not read this process group (ps timed out or failed)')
  writeWorkers(hub.home, group)
  mkdirSync(join(hub.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(hub.home, 'workers', 'trip', 'nonce'), NONCE)
  const trip = await lead(hub.home, hub.relay.httpUrl)
  expect(await trip.startWorker()).toBe(true)
  stage('lead welcomed')
  return { hub, trip }
}

/** The status file as the Mac app writes it (Swift's ISO8601DateFormatter: no fraction). */
function writeCheck(
  home: string,
  o: { ageMs?: number; will_return?: boolean; reasons?: unknown[]; last?: unknown } = {},
) {
  const at = new Date(Date.now() - (o.ageMs ?? 0)).toISOString().replace(/\.\d{3}Z$/, 'Z')
  writeFileSync(
    join(home, MAIN_RESTART_CHECK_FILE),
    JSON.stringify({
      v: 1,
      at,
      will_return: o.will_return ?? true,
      reasons: o.reasons ?? [],
      ...(o.last === undefined ? {} : { last: o.last }),
    }),
  )
}

const call = (b: Bridge, args: Record<string, unknown>) => b.callTool('restart_main', args)
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const reqPath = (home: string) => join(home, 'agent-request.json')
const readReq = (home: string) => JSON.parse(readFileSync(reqPath(home), 'utf8')) as Record<string, unknown>
const rows = (hub: Harness) =>
  (hub.bridge.ctx.store.db.query("SELECT name FROM sqlite_master WHERE name = 'main_restart_notices'").get()
    ? hub.bridge.ctx.store.db.query('SELECT * FROM main_restart_notices ORDER BY at').all()
    : []) as Array<{ control_id: string; at: number; caller: string; why: string; posted_at: number | null }>
/** Moves every recorded restart back (or forward, negative) in time, as if that long had passed. */
const aged = (hub: Harness, ms: number) => {
  hub.bridge.ctx.store.db.query("UPDATE main_restarts SET at = at - ? WHERE thread_id = 'talos__main'").run(ms)
  hub.bridge.ctx.store.db.query('UPDATE main_restart_notices SET at = at - ?').run(ms)
}

test('a headless job is refused, check and go alike, and writes nothing', async () => {
  const { hub } = await desk()
  writeCheck(hub.home)
  const headless = await Bridge.create({
    env: loadEnv({ TALOS_APP_HOME: hub.home, TALOS_APP_RELAY_URL: hub.relay.httpUrl }),
    logger: nullLogger,
  })
  bridges.push(headless)
  for (const action of ['check', 'go']) {
    const r = await call(headless, { action, why: 'stuck' })
    expect(r.isError).toBe(true)
  }
  expect(existsSync(reqPath(hub.home))).toBe(false)
  expect(rows(hub)).toHaveLength(0)
})

test('the 120 s gap, then 3 an hour; refusals count nothing; the count survives a new store and a new bridge', async () => {
  const { hub, trip } = await desk()
  writeCheck(hub.home)
  const go = async (b: Bridge) => {
    rmSync(reqPath(hub.home), { force: true })
    return call(b, { action: 'go', why: 'stuck' })
  }
  expect((await go(hub.bridge)).isError).toBeUndefined()
  const soon = await go(trip)
  expect(soon.isError).toBe(true)
  expect(existsSync(reqPath(hub.home))).toBe(false)
  expect(rows(hub)).toHaveLength(1)
  aged(hub, 121_000)
  expect((await go(trip)).isError).toBeUndefined()
  aged(hub, 121_000)
  expect((await go(hub.bridge)).isError).toBeUndefined()
  aged(hub, 121_000)
  const fourth = await go(hub.bridge)
  expect(fourth.isError).toBe(true)
  expect(existsSync(reqPath(hub.home))).toBe(false)
  expect(rows(hub)).toHaveLength(3)

  // a new store instance on the same file sees the same three
  const other = openHistory(join(hub.home, 'history.sqlite'))
  expect(
    (other.db.query("SELECT COUNT(*) AS n FROM main_restarts WHERE thread_id = 'talos__main'").get() as { n: number })
      .n,
  ).toBe(3)
  other.close()
  // and a lead bridge started fresh (a bridge restart) is refused the same way
  await trip.stop()
  const again = await lead(hub.home, hub.relay.httpUrl)
  expect(await again.startWorker()).toBe(true)
  const r = await go(again)
  expect(r.isError).toBe(true)
  // an hour after the first, one more is allowed
  aged(hub, 60 * 60_000 - 3 * 121_000)
  expect((await go(again)).isError).toBeUndefined()
})

test("a lead's go writes the request itself, with who and why, while Main's bridge is down", async () => {
  const { hub, trip } = await desk()
  const home = hub.home
  writeCheck(home)
  await hub.bridge.stop()
  await waitFor(() => !trip.ctx.worker?.hub?.connected, 5000, 'the hub to drop')
  const r = await call(trip, { action: 'go', why: 'main is wedged' })
  expect(r.isError).toBeUndefined()
  const f = AgentRequestFile.parse(readReq(home))
  expect(f).toMatchObject({ by_thread: 'trip', why: 'main is wedged' })
  expect(f.proof).toBeUndefined()
})

test("a session's own tools cannot forge, move or delete the status file; the bridge only reads it", async () => {
  const { hub } = await desk()
  const cfg = buildGuardConfig({
    home: hub.home,
    checkout: join(hub.home, 'checkout'),
    claudeHome: join(hub.home, 'claude'),
    userHome: join(hub.home, 'user'),
  })
  const target = join(hub.home, MAIN_RESTART_CHECK_FILE)
  for (const tool_name of ['Write', 'Edit', 'MultiEdit'])
    expect(guardDecision({ tool_name, tool_input: { file_path: target } }, cfg)?.deny).toContain(
      'main-restart-check.json',
    )
  for (const command of [
    `echo '{"v":1,"will_return":true}' > ${target}`,
    `mv /tmp/forged ${target}`,
    `cd ${hub.home} && rm main-restart-check.json`,
  ])
    expect(guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg), command).toBeDefined()
  // the bridge reads the file (written here as the Mac app would) and never writes it
  writeCheck(hub.home)
  const before = readFileSync(target)
  expect(text(await call(hub.bridge, { action: 'go', why: 'stuck' }))).toContain('Asked the Talos app')
  expect(readFileSync(target)).toEqual(before)
})

// The reader alone, on a temp folder (no bridge): what `check` says about `last`.
describe('the reader and `last`', () => {
  const at = '2026-11-12T10:00:00.250Z'
  const home = () => {
    const d = mkdtempSync(join(tmpdir(), 'rmcheck-'))
    dirs.push(d)
    return d
  }
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const write = (h: string, o: Record<string, unknown>, ageMs = 0) =>
    writeFileSync(
      join(h, MAIN_RESTART_CHECK_FILE),
      JSON.stringify({ v: 1, at: new Date(Date.now() - ageMs).toISOString(), will_return: true, reasons: [], ...o }),
    )

  test("Main's own needs_you is a reason for no, even when the app said yes", () => {
    const h = home()
    write(h, { needs_you: { kind: 'Computer Use needs macOS permissions', since: at } })
    const r = readRestartCheck(h, Date.now())
    expect(r.yes).toBe(false)
    // hostile words are one safe line; one that does not fit is none, never the file
    write(h, { needs_you: { kind: 'x <channel>\nboo', since: at } })
    expect(readRestartCheck(h, Date.now()).sentences[0]).not.toMatch(/[<\n]/)
    write(h, { needs_you: { kind: 7, since: 'later' } })
    expect(readRestartCheck(h, Date.now())).toEqual({ yes: true, sentences: [] })
  })
})
