// A thread with its own session: the app's context chip and Session panel must show THAT worker's context, so the
// bridge sends each dedicated worker's context as a scoped `session.state` (docs/OPTION-C.md 9.3). The numbers come from
// the worker's own transcript (Claude Code's `<config dir>/projects/<folder>/<session id>.jsonl`), read by the hub on its
// poll. Real bridge over the FakeRelay, workers.json written the way the desktop supervisor writes it, a fake transcript
// in a temp HOME. No real claude.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionState } from '@talos-app/protocol'
import { type Harness, startHarness, waitFor } from './helpers.ts'

const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const CWD = '/Users/example/Trip folder'
let h: Harness | undefined
const PRELOAD_CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR
afterEach(async () => {
  if (PRELOAD_CLAUDE_DIR) process.env.CLAUDE_CONFIG_DIR = PRELOAD_CLAUDE_DIR
  await h?.stop()
  h = undefined
})

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

async function hub(relayFeatures?: string[]) {
  const fakeHome = mkdtempSync(join(tmpdir(), 'ctx-home-'))
  process.env.CLAUDE_CONFIG_DIR = join(fakeHome, '.claude') // a folder of its own per test; restored after
  h = await startHarness({
    env: { HOME: fakeHome },
    ...(relayFeatures ? { relay: { relayFeatures } } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, thread('trip', { session: 'dedicated' }), thread('plain')],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return { hh: h, fakeHome }
}

function writeWorkers(home: string, state: string, over: Record<string, unknown> = {}) {
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: { state, session_id: SESSION, tmux: 't-trip', pane_pid: 0, cwd: CWD, error: null, ...over },
      },
    }),
  )
}

const transcriptFile = (fakeHome: string) =>
  join(fakeHome, '.claude', 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'), `${SESSION}.jsonl`)

const assistant = (
  usage: { input: number; create: number; read: number },
  over: Record<string, unknown> = {},
  at = '2026-11-08T10:00:00.000Z',
) =>
  `${JSON.stringify({
    type: 'assistant',
    timestamp: at,
    isSidechain: false,
    sessionId: SESSION,
    message: {
      role: 'assistant',
      model: 'claude-opus-4-5',
      usage: {
        input_tokens: usage.input,
        cache_creation_input_tokens: usage.create,
        cache_read_input_tokens: usage.read,
        output_tokens: 300,
      },
    },
    ...over,
  })}\n`

function writeTranscript(fakeHome: string, text: string) {
  const f = transcriptFile(fakeHome)
  mkdirSync(join(f, '..'), { recursive: true })
  writeFileSync(f, text)
}

describe('a dedicated worker reports its own context', () => {
  test('the numbers are the last call input: input + cache creation + cache read, against a 200k window', async () => {
    const { hh, fakeHome } = await hub()
    writeTranscript(
      fakeHome,
      assistant({ input: 5, create: 100, read: 1000 }) + assistant({ input: 6, create: 1200, read: 40000 }),
    )
    writeWorkers(hh.home, 'live')
    hh.bridge.optionCTick()
    const f = await hh.relay.expectFrame('session.state', (x) => x.state.scope !== undefined, {
      direction: 'from_bridge',
    })
    expect(f.state.scope).toEqual({ thread_id: 'trip' })
    expect(f.state.session_id).toBe(SESSION)
    expect(f.state.context).toEqual({ tokens: 41206, window: 200000, percent: 20.6 })
    expect(f.state.capabilities).toEqual([]) // no controls: the app greys them
    expect(f.state.rate_limits).toEqual([]) // weekly usage is account-wide: it rides on main's state (usage-pool.ts)
    expect(f.state.at).toBe('2026-11-08T10:00:00.000Z') // as fresh as the worker's last reply
    // the strict parser an app has accepts it
    expect(SessionState.safeParse(f.state).success).toBe(true)
  })

  test('a session with no transcript yet reports a state with no context, so an old reading is replaced', async () => {
    const { hh } = await hub()
    writeWorkers(hh.home, 'live')
    hh.bridge.optionCTick()
    const f = await hh.relay.expectFrame('session.state', (x) => x.state.scope !== undefined, {
      direction: 'from_bridge',
    })
    expect(f.state.context).toBeUndefined()
  })
})

describe('the window of an inherit worker is the model it was launched with', () => {
  // The launcher passes no --model for `inherit` (WorkerSpec.swift), so Claude Code takes `model` from its settings files.
  const setModel = (fakeHome: string, model: string) => {
    mkdirSync(join(fakeHome, '.claude'), { recursive: true })
    writeFileSync(join(fakeHome, '.claude', 'settings.json'), JSON.stringify({ model }))
  }
  const ctxOf = async (hh: Harness) =>
    (await hh.relay.expectFrame('session.state', (x) => x.state.scope !== undefined, { direction: 'from_bridge' }))
      .state.context

  test('inherit + main configured opus[1m]: 158k is ~16%, not 79%', async () => {
    const { hh, fakeHome } = await hub()
    setModel(fakeHome, 'opus[1m]')
    writeTranscript(fakeHome, assistant({ input: 0, create: 0, read: 158_000 }))
    writeWorkers(hh.home, 'live')
    hh.bridge.optionCTick()
    expect(await ctxOf(hh)).toEqual({ tokens: 158000, window: 1000000, percent: 15.8 })
  })
})
