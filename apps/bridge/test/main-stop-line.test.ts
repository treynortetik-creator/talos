// The main agent's stop line through the real bridge (router/main-stop-wiring.ts): Main's session is the mod's while the mod is live, else a
// record of Main's own permission hook that the relay proved (the socket's peer is under Main's claude, and claude itself made the hook).
// The poll then posts ONE line in the default thread with the Open terminal action for Main. Real hub and bridge, a throwaway home.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { claudeConfigDir } from '../src/claude-dir.ts'
import { noteMainHook } from '../src/permission/main-hook-note.ts'
import { MAIN_ERROR_LINE, STOP_LINE } from '../src/router/stop-reason-words.ts'
import { transcriptPath } from '../src/router/worker-context.ts'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const OTHER = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
/** The test process stands in for Main's claude: the first of the bridge's session pids, and the socket peer under it. */
const CLAUDE = process.pid
/** A sample with every record's time set to now (older stops are history to the watch). */
const fresh = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const r = JSON.parse(l) as Record<string, unknown>
      if ('timestamp' in r) r.timestamp = new Date().toISOString()
      return JSON.stringify(r)
    })

let h: Harness | undefined
/** Every transcript a test wrote: the Claude folder outlives the harness within one bun process, so another file's thread watch would read them. */
const written: string[] = []
afterEach(async () => {
  for (const p of written.splice(0)) rmSync(p, { force: true })
  await h?.stop()
  h = undefined
})

async function start(relay = false) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: relay,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  h.bridge.ctx.permission.setSessionPids([CLAUDE])
  const claude = claudeConfigDir(h.bridge.ctx.env.userHome, h.bridge.ctx.env.claudeConfigDir)
  expect(realpathSync(claude).startsWith(realpathSync(tmpdir()))).toBe(true)
  return { x: h, claude }
}

/** The mod link says Main's session is `session` (the way session-activity.ts reads it). */
const modLive = (x: Harness, session: string, busy = false) => {
  x.bridge.ctx.mod.liveState = () =>
    ({
      session_id: session,
      source: 'mod',
      capabilities: [],
      busy,
      rate_limits: [],
      surfaces: [],
      at: new Date().toISOString(),
    }) as never
}

/** A hook request, as hub/server.ts hands it over. The defaults are Main's own claude and a peer under it. */
async function hook(x: Harness, extra: Record<string, unknown> = {}) {
  const ctl = new AbortController()
  const call = x.bridge.ctx.permission.onHookRequest(
    {
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      pid: CLAUDE,
      peer_pid: CLAUDE,
      cwd: '/home/alex/project',
      session_id: SESSION,
      ...extra,
    } as never,
    ctl.signal,
  )
  ctl.abort()
  await call
}

function putTranscript(claude: string, lines: string[], ageMs = 60_000, session = SESSION) {
  const path = transcriptPath(claude, '/home/alex/project', session)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`)
  written.push(path)
  const at = new Date(Date.now() - ageMs)
  utimesSync(path, at, at)
  return path
}

const mainThread = (x: Harness) => x.bridge.ctx.config.config.default_thread
const linesIn = (x: Harness): MessageT[] =>
  x.bridge.ctx.store.page({ thread_id: mainThread(x), limit: 50 }).messages.filter((m) => m.author === 'system')
const told = (x: Harness, text: string) => linesIn(x).filter((l) => l.text === text)
const record = (x: Harness) => x.bridge.ctx.store.kvGet('main_session')
const tick = (x: Harness) => x.bridge.optionCTick()
const quiet = () => sleep(t(150)) // timing-ok: negative window: nothing more is posted

describe('the main agent stop line, through the bridge', () => {
  test('the mod names Main (no hook at all, as with skip-permissions): a refusal gets ONE line with Open terminal for Main', async () => {
    const { x, claude } = await start()
    modLive(x, SESSION)
    putTranscript(claude, fresh('refusal'))
    tick(x)
    await eventually(() => expect(told(x, MAIN_ERROR_LINE.refusal)).toHaveLength(1))
    expect(told(x, MAIN_ERROR_LINE.refusal)[0]?.actions).toEqual([{ kind: 'open_terminal', thread: 'main' }])
    tick(x)
    tick(x)
    await quiet()
    expect(told(x, MAIN_ERROR_LINE.refusal)).toHaveLength(1)
  })

  test("no mod, a hook the relay proved is Main's own: the same line", async () => {
    const { x, claude } = await start()
    await hook(x)
    expect(JSON.parse(record(x) ?? 'null')).toMatchObject({ session: SESSION, pid: CLAUDE })
    putTranscript(claude, fresh('refusal'))
    tick(x)
    await eventually(() => expect(told(x, MAIN_ERROR_LINE.refusal)).toHaveLength(1))
  })

  test('an open AskUserQuestion is a line; a reply that only ends on "?" is none', async () => {
    const { x, claude } = await start()
    modLive(x, SESSION)
    putTranscript(claude, fresh('trailing-question'))
    tick(x)
    tick(x)
    await quiet()
    expect(linesIn(x).filter((l) => (l.text ?? '').includes('The main agent'))).toHaveLength(0)
    putTranscript(claude, fresh('open-ask-question'))
    tick(x)
    await eventually(() => expect(told(x, STOP_LINE.ask('The main agent'))).toHaveLength(1))
  })
})

describe('only a proven Main hook is recorded', () => {
  test("a peer that is not under Main's claude is never recorded", async () => {
    const { x } = await start()
    await hook(x, { peer_pid: 1 })
    await hook(x, { peer_pid: undefined })
    expect(record(x)).toBeUndefined()
  })

  test('the pid of an ancestor of claude (not claude itself) is never recorded, even with a peer under claude', async () => {
    const { x } = await start()
    x.bridge.ctx.permission.setSessionPids([CLAUDE, process.ppid])
    await hook(x, { pid: process.ppid })
    expect(record(x)).toBeUndefined()
  })

  test("a thread session's hook never writes the record", async () => {
    const { x } = await start()
    await hook(x, { thread: 'trip' })
    expect(record(x)).toBeUndefined()
  })

  test('a record made by an earlier claude (a restarted Main) is never read; a new session id replaces it', async () => {
    const { x, claude } = await start()
    await hook(x)
    putTranscript(claude, fresh('refusal'))
    x.bridge.ctx.permission.setSessionPids([CLAUDE + 1]) // Main restarted: another claude
    tick(x)
    tick(x)
    await quiet()
    expect(linesIn(x).filter((l) => l.text === MAIN_ERROR_LINE.refusal)).toHaveLength(0)
    x.bridge.ctx.permission.setSessionPids([CLAUDE])
    await hook(x, { session_id: OTHER })
    expect(JSON.parse(record(x) ?? 'null')).toMatchObject({ session: OTHER })
  })
})

describe('what holds or silences a line', () => {
  test('a step held by a pending permission card is not stuck', async () => {
    const { x, claude } = await start(true)
    modLive(x, SESSION)
    const ctl = new AbortController()
    const pending = x.bridge.ctx.permission.onHookRequest(
      { tool_name: 'Bash', tool_input: { command: 'ls' }, pid: CLAUDE, peer_pid: CLAUDE, session_id: SESSION } as never,
      ctl.signal,
    )
    await eventually(() => expect(x.bridge.ctx.permission.pendingFor(mainThread(x))).toBe(true))
    putTranscript(claude, fresh('tool-no-result'), 45 * 60_000)
    tick(x)
    tick(x)
    await quiet()
    expect(linesIn(x).filter((l) => (l.text ?? '').includes('no result'))).toHaveLength(0)
    ctl.abort()
    await pending
  })
})

describe("a nested claude's hook is not Main's", () => {
  const req = { tool_name: 'Bash', tool_input: {}, pid: CLAUDE, peer_pid: 900, session_id: SESSION }
  const none = { decision: 'none', reason: 'unreadable' } as never
  test('hook, shell, claude (two hops) is recorded; one more hop (a nested claude between) is not', async () => {
    const { x } = await start()
    const parents = new Map<number, number>([
      [900, 800],
      [800, CLAUDE],
    ])
    noteMainHook(x.bridge.ctx, req as never, none, [CLAUDE], (p) => parents.get(p))
    expect(JSON.parse(record(x) ?? 'null')).toMatchObject({ session: SESSION, pid: CLAUDE })
    x.bridge.ctx.store.kvDelete('main_session')
    const nested = new Map<number, number>([
      [900, 800],
      [800, 700],
      [700, CLAUDE],
    ])
    noteMainHook(x.bridge.ctx, req as never, none, [CLAUDE], (p) => nested.get(p))
    expect(record(x)).toBeUndefined()
  })
})
