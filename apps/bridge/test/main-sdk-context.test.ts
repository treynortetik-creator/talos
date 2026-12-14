// Main on the SDK runtime has no statusline or mod, so its context reaches the app from the messages of its own query (#1465): the SDK host
// writes the last main-chain reply's usage and the result's context window to run/main-sdk-context.json, and sdkMainState (the state the bridge
// sends for Main) carries them as `context`, the shape a CLI Main gets from its mod.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionState } from '@talos-app/protocol'
import { MAIN_CONTEXT_FILE, MAIN_LIVE_FILE, sdkMainState } from '../src/main-wake.ts'
import { SdkContextRecorder } from '../src/sdk-thread/context-meter.ts'
import type { SdkMessage } from '../src/sdk-thread/port.ts'

const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const NOW = Date.parse('2026-12-13T12:00:00.000Z')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(session = SID) {
  const home = mkdtempSync(join(tmpdir(), 'main-ctx-'))
  dirs.push(home)
  mkdirSync(join(home, 'run'), { recursive: true })
  writeFileSync(join(home, MAIN_LIVE_FILE), JSON.stringify({ pid: 1, at: NOW, session }))
  const clock = { now: NOW }
  const rec = new SdkContextRecorder({ home, now: () => clock.now, file: () => join(home, MAIN_CONTEXT_FILE) })
  return { home, rec, clock, state: () => sdkMainState(home, clock.now)?.state }
}
const reply = (input: number, create: number, read: number, over: Record<string, unknown> = {}) =>
  ({
    type: 'assistant',
    session_id: SID,
    parent_tool_use_id: null,
    message: { usage: { input_tokens: input, cache_creation_input_tokens: create, cache_read_input_tokens: read } },
    ...over,
  }) as SdkMessage
const result = (w: number) =>
  ({
    type: 'result',
    subtype: 'success',
    session_id: SID,
    modelUsage: { m: { contextWindow: w } },
  }) as unknown as SdkMessage

describe('Main on the SDK runtime reports its context', () => {
  test('a reply gives main’s state a context against the guessed window, and the app’s parser accepts it', () => {
    const s = setup()
    s.rec.onMessage('main', SID, reply(6, 1200, 40000))
    expect(s.state()?.context).toEqual({ tokens: 41206, window: 200_000, percent: 20.6 })
    expect(SessionState.safeParse(s.state()).success).toBe(true)
  })

  test('the result’s window is used: 1M reads 4.1%', () => {
    const s = setup()
    s.rec.onMessage('main', SID, reply(6, 1200, 40000))
    s.rec.onMessage('main', SID, result(1_000_000))
    expect(s.state()?.context).toEqual({ tokens: 41206, window: 1_000_000, percent: 4.1 })
  })

  test('a reading of another session is not main’s', () => {
    const s = setup('a2b3c4d5-0000-4000-8000-000000000000')
    s.rec.onMessage('main', SID, reply(6, 1200, 40000))
    expect(s.state()?.context).toBeUndefined()
  })

  test('after a compaction the reading is dropped until the next reply, which gives the post-compact figure', () => {
    const s = setup()
    s.rec.onMessage('main', SID, reply(6, 1200, 40000))
    // the summarising call's own reply and the boundary: the old figure must not stand
    s.rec.onMessage('main', SID, { type: 'system', subtype: 'compact_boundary', session_id: SID } as SdkMessage)
    expect(s.state()?.context).toBeUndefined()
    s.rec.onMessage('main', SID, reply(3, 0, 9000))
    expect(s.state()?.context).toEqual({ tokens: 9003, window: 200_000, percent: 4.5 })
  })

  // #1504: a local slash command (/cost, /model ...) makes the SDK emit a synthetic reply (model "<synthetic>", usage all zero) and a result
  // that did no model call (zero usage, a default window). Neither is a reading.
  const synthetic = () =>
    reply(0, 0, 0, {
      message: {
        model: '<synthetic>',
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    })
  const idleResult = (w: number) =>
    ({
      type: 'result',
      subtype: 'success',
      session_id: SID,
      modelUsage: {
        m: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: w },
      },
    }) as unknown as SdkMessage

  test('a slash command’s synthetic reply and idle result leave the real reading and window alone (#1504)', () => {
    const s = setup()
    s.rec.onMessage('main', SID, reply(6, 1200, 148794))
    s.rec.onMessage('main', SID, result(200_000))
    s.rec.onMessage('main', SID, synthetic())
    s.rec.onMessage('main', SID, idleResult(1_000_000))
    expect(s.state()?.context).toEqual({ tokens: 150_000, window: 200_000, percent: 75 })
  })

  test('a slash command before any real reply writes nothing (#1504)', () => {
    const s = setup()
    s.rec.onMessage('main', SID, synthetic())
    s.rec.onMessage('main', SID, idleResult(1_000_000))
    expect(s.state()?.context).toBeUndefined()
  })
})
