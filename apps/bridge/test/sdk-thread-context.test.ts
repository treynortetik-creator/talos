// An SDK thread's usage reaches the app's context chip like a pane thread's does (#1465). Real bridge over the FakeRelay; the SDK
// runner's own registry (sdk-workers.json) written the way the runner writes it, a fake transcript in a temp HOME. No real claude.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionState } from '@talos-app/protocol'
import { type Harness, startHarness, waitFor } from './helpers.ts'

const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const CWD = '/home/alex/trip'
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
  created_at: '2026-12-01T00:00:00.000Z',
  ...extra,
})

const entry = (state: string) => ({
  state,
  session_id: SESSION,
  tmux: 't-trip',
  pane_pid: 0,
  cwd: CWD,
  error: null,
  runtime: 'sdk',
})

async function hub() {
  const fakeHome = mkdtempSync(join(tmpdir(), 'sdk-ctx-home-'))
  process.env.CLAUDE_CONFIG_DIR = join(fakeHome, '.claude')
  h = await startHarness({
    env: { HOME: fakeHome },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, thread('trip', { session: 'dedicated', runtime: 'sdk' })],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return { hh: h, fakeHome }
}

describe('an SDK thread reports its own context', () => {
  test('a live SDK thread: the last reply sums into a scoped session.state the app can parse', async () => {
    const { hh, fakeHome } = await hub()
    const t = join(fakeHome, '.claude', 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'), `${SESSION}.jsonl`)
    mkdirSync(join(t, '..'), { recursive: true })
    writeFileSync(
      t,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-13T10:00:00.000Z',
        isSidechain: false,
        message: {
          model: 'claude-opus-5-5',
          usage: {
            input_tokens: 6,
            cache_creation_input_tokens: 1200,
            cache_read_input_tokens: 40000,
            output_tokens: 9,
          },
        },
      })}\n`,
    )
    // the supervisor's file has no entry for it (an SDK thread lives in the runner's file); it is fresh, as the supervisor keeps it
    writeFileSync(
      join(hh.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
        threads: {},
      }),
    )
    writeFileSync(join(hh.home, 'sdk-workers.json'), JSON.stringify({ v: 1, threads: { trip: entry('live') } }))
    hh.bridge.optionCTick()
    const f = await hh.relay.expectFrame('session.state', (x) => x.state.scope !== undefined, {
      direction: 'from_bridge',
    })
    expect(f.state.scope).toEqual({ thread_id: 'trip' })
    expect(f.state.capabilities).toEqual(['stop'])
    expect(f.state.context).toEqual({ tokens: 41206, window: 200000, percent: 20.6 })
    expect(SessionState.safeParse(f.state).success).toBe(true)
  })
})
