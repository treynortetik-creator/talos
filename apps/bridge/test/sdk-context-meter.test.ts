// An SDK thread's context meter is fed from the messages of its own query (#1465): the last main-chain reply's usage is what the call put in
// the window, and a result's `modelUsage.contextWindow` is the window's true size. The recorder writes them beside the thread's other worker
// files; the feed that sends a thread's scoped session.state (router/worker-context.ts) reads them, so the app needs no SDK special case.
// No transcript is written in any test here: the numbers must not depend on Claude Code's file.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionState, type SessionStateT, type WorkersFileT } from '@talos-app/protocol'
import { WorkerContextFeed } from '../src/router/worker-context.ts'
import { SdkContextRecorder } from '../src/sdk-thread/context-meter.ts'
import type { SdkMessage } from '../src/sdk-thread/port.ts'

const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const NOW = Date.parse('2026-12-13T12:00:00.000Z')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(entry: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sdk-ctx-'))
  dirs.push(root)
  const clock = { now: NOW }
  const rec = new SdkContextRecorder({ home: root, now: () => clock.now })
  const file = {
    v: 1,
    supervisor: { pid: 1, heartbeat_at: new Date(NOW).toISOString(), workers_supported: true },
    unavailable: [],
    threads: {
      trip: {
        state: 'live',
        runtime: 'sdk',
        session_id: SID,
        tmux: 't-trip',
        pane_pid: 0,
        cwd: '/home/alex/trip',
        error: null,
        ...entry,
      },
    },
  } as unknown as WorkersFileT
  const feed = new WorkerContextFeed({ claudeDir: () => join(root, 'claude'), talosHome: root, now: () => clock.now })
  const tick = () => {
    const sent: SessionStateT[] = []
    feed.tick(
      file,
      () => true,
      (s) => sent.push(s),
    )
    return sent
  }
  return { rec, tick, clock }
}

const assistant = (input: number, create: number, read: number, over: Record<string, unknown> = {}): SdkMessage =>
  ({
    type: 'assistant',
    session_id: SID,
    parent_tool_use_id: null,
    message: {
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: create,
        cache_read_input_tokens: read,
        output_tokens: 9,
      },
    },
    ...over,
  }) as SdkMessage
const result = (contextWindow: number): SdkMessage =>
  ({
    type: 'result',
    subtype: 'success',
    session_id: SID,
    usage: { input_tokens: 99, output_tokens: 99 },
    modelUsage: { 'claude-opus-5-5': { contextWindow, inputTokens: 99 } },
  }) as unknown as SdkMessage

describe('an SDK thread feeds its context meter from its own messages', () => {
  test('a reply with no transcript on disk gives input + cache creation + cache read against the guessed window', () => {
    const s = setup()
    s.rec.onMessage('trip', SID, assistant(6, 1200, 40000))
    const sent = s.tick()
    expect(sent[0]?.context).toEqual({ tokens: 41206, window: 200_000, percent: 20.6 })
    expect(sent[0]?.capabilities).toEqual(['stop'])
    expect(SessionState.safeParse(sent[0]).success).toBe(true)
  })

  test('the result’s contextWindow is the window: a plain model name on a 1M window reads 4.1%, not 20.6%', () => {
    const s = setup()
    s.rec.onMessage('trip', SID, assistant(6, 1200, 40000))
    s.rec.onMessage('trip', SID, result(1_000_000))
    expect(s.tick()[0]?.context).toEqual({ tokens: 41206, window: 1_000_000, percent: 4.1 })
  })

  test('a sub-agent reply (parent_tool_use_id set) and a reply with no usage change nothing', () => {
    const s = setup()
    s.rec.onMessage('trip', SID, assistant(6, 1200, 40000))
    s.rec.onMessage('trip', SID, assistant(1, 0, 900_000, { parent_tool_use_id: 'toolu_1' }))
    s.rec.onMessage('trip', SID, {
      type: 'assistant',
      session_id: SID,
      parent_tool_use_id: null,
      message: {},
    } as SdkMessage)
    expect(s.tick()[0]?.context?.tokens).toBe(41206)
  })

  test('a reading from another session id is not this session’s', () => {
    const s = setup()
    s.rec.onMessage('trip', SID, assistant(6, 0, 1000, { session_id: 'a2b3c4d5-0000-4000-8000-000000000000' }))
    expect(s.tick()[0]?.context).toBeUndefined()
  })

  test('a pane thread ignores the file: only an SDK entry reads it', () => {
    const s = setup({ runtime: undefined })
    s.rec.onMessage('trip', SID, assistant(6, 1200, 40000))
    expect(s.tick()[0]?.context).toBeUndefined()
  })

  test('a thread name that is not a thread id writes nothing and never throws', () => {
    const s = setup()
    expect(() => s.rec.onMessage('../escape', SID, assistant(1, 1, 1))).not.toThrow()
  })
})
