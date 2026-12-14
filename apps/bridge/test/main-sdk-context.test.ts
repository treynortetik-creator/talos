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

  // #1533: the result's modelUsage names the model's own window (1M), but the session's is what the SDK's context call says (/context: 400k)
  test('the window the session reports replaces the result’s (#1533)', () => {
    const s = setup()
    s.rec.onMessage('main', SID, reply(6, 1000, 87994))
    s.rec.onMessage('main', SID, result(1_000_000))
    expect(s.state()?.context).toEqual({ tokens: 89_000, window: 1_000_000, percent: 8.9 })
    s.rec.setWindow('main', SID, 400_000)
    expect(s.state()?.context).toEqual({ tokens: 89_000, window: 400_000, percent: 22.3 })
  })

  test('a reported window waits for a reply and ignores an insane size (#1533)', () => {
    const s = setup()
    s.rec.setWindow('main', SID, 400_000) // no reply yet: nothing to show
    expect(s.state()?.context).toBeUndefined()
    s.rec.onMessage('main', SID, reply(6, 1000, 87994))
    expect(s.state()?.context).toEqual({ tokens: 89_000, window: 400_000, percent: 22.3 })
    s.rec.setWindow('main', SID, 10) // not a sane window: ignored
    expect(s.state()?.context?.window).toBe(400_000)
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

  // the lead's rule: a context call that gives no figure leaves the result's window, never a 0% or an error
  describe('the window stays the result’s when the session’s own call gives none (#1533)', () => {
    const sync = async (q: unknown, askMs = 15) => {
      const s = setup()
      const rec = new SdkContextRecorder({
        home: s.home,
        now: () => s.clock.now,
        file: () => join(s.home, MAIN_CONTEXT_FILE),
        askMs,
      })
      rec.onMessage('main', SID, reply(6, 1000, 87994))
      rec.onMessage('main', SID, result(1_000_000))
      rec.syncWindow('main', SID, result(1_000_000), q as never)
      await new Promise((r) => setTimeout(r, askMs * 4))
      return s.state()?.context
    }
    const kept = { tokens: 89_000, window: 1_000_000, percent: 8.9 }
    test('missing method', async () => expect(await sync({})).toEqual(kept))
    test('no query', async () => expect(await sync(undefined)).toEqual(kept))
    test('throws', async () =>
      expect(
        await sync({
          getContextUsage: () => {
            throw new Error('x')
          },
        }),
      ).toEqual(kept))
    test('rejects', async () =>
      expect(await sync({ getContextUsage: () => Promise.reject(new Error('x')) })).toEqual(kept))
    for (const bad of [0, Number.NaN, -1, Number.POSITIVE_INFINITY, '400000', null, 1.5])
      test(`maxTokens ${String(bad)}`, async () =>
        expect(await sync({ getContextUsage: async () => ({ totalTokens: 89_000, maxTokens: bad }) })).toEqual(kept))
    test('hangs: the result’s window stands, and a late answer is not used', async () => {
      let late: (v: unknown) => void = () => {}
      const s = await sync({ getContextUsage: () => new Promise((r) => (late = r)) })
      expect(s).toEqual(kept)
      late({ totalTokens: 89_000, maxTokens: 400_000 })
      await new Promise((r) => setTimeout(r, 20))
      expect(s).toEqual(kept)
    })
    test('a good answer in time still sets it', async () =>
      expect(await sync({ getContextUsage: async () => ({ totalTokens: 89_000, maxTokens: 400_000 }) })).toEqual({
        tokens: 89_000,
        window: 400_000,
        percent: 22.3,
      }))
  })
})
