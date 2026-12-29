import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type SessionStateT, type WorkersFileT, workerContextPath } from '@talos-app/protocol'
import { transcriptPath, WorkerContextFeed } from '../src/router/worker-context.ts'
import { SdkContextRecorder } from '../src/sdk-thread/context-meter.ts'

const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const CWD = '/home/alex/trip'
const NOW = Date.parse('2026-11-12T18:00:00.000Z')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(tokens: number, model = 'claude-opus-5-5') {
  const clock = { now: NOW }
  const root = mkdtempSync(join(tmpdir(), 'ctx-window-'))
  dirs.push(root)
  const claudeDir = join(root, 'claude')
  const talosHome = join(root, 'talos')
  const transcript = (sid: string, n: number) => {
    const t = transcriptPath(claudeDir, CWD, sid)
    mkdirSync(join(t, '..'), { recursive: true })
    writeFileSync(
      t,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-12T17:59:00.000Z',
        message: { model, usage: { input_tokens: n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      })}\n`,
    )
  }
  transcript(SID, tokens)
  mkdirSync(join(talosHome, 'workers', 'trip'), { recursive: true })
  const file = {
    v: 1,
    supervisor: { pid: 1, heartbeat_at: new Date(NOW).toISOString(), workers_supported: true },
    unavailable: [],
    threads: { trip: { state: 'live', session_id: SID, tmux: 't-trip', pane_pid: 0, cwd: CWD, error: null, model } },
  } as unknown as WorkersFileT
  const feed = new WorkerContextFeed({ claudeDir: () => claudeDir, talosHome, now: () => clock.now })
  const tick = () => {
    const sent: SessionStateT[] = []
    feed.tick(
      file,
      () => true,
      (s) => sent.push(s),
    )
    return sent
  }
  const ctxPath = workerContextPath(talosHome, 'trip')
  const writeCtx = (over: Record<string, unknown> = {}, atMs = NOW - 60_000, mtimeMs = atMs) => {
    writeFileSync(ctxPath, JSON.stringify({ v: 1, session_id: SID, window: 1_000_000, at: atMs / 1000, ...over }))
    utimesSync(ctxPath, mtimeMs / 1000, mtimeMs / 1000)
  }
  return { tick, writeCtx, ctxPath, root, clock, transcript, file }
}

describe('after /clear the file names a new session while workers.json still names the old one', () => {
  const OTHER = 'a2b3c4d5-0000-4000-8000-000000000000'
  test('the last good window of the session workers.json names is kept: 190k stays 19%, not 95%', () => {
    const s = setup(190_000)
    s.writeCtx()
    expect(s.tick()[0]?.context).toEqual({ tokens: 190_000, window: 1_000_000, percent: 19 })
    s.writeCtx({ session_id: OTHER, window: 200_000, pad: 'new' }, NOW - 30_000)
    expect(s.tick()).toEqual([]) // nothing changed for the owner
  })
})

test("after a restart the first reply keeps the window this session last had, and never another session's", () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ctx-window-')), 'sdk-context.json')
  dirs.push(join(file, '..'))
  const recorder = () => new SdkContextRecorder({ home: '', now: () => NOW, file: () => file })
  const reply = (sid: string, n: number) =>
    ({ type: 'assistant', session_id: sid, message: { model: 'claude-opus-5-5', usage: { input_tokens: n } } }) as never
  const window = () => JSON.parse(readFileSync(file, 'utf8')).window
  const before = recorder()
  before.onMessage('trip', SID, reply(SID, 116_000))
  before.setWindow('trip', SID, 1_000_000)
  recorder().onMessage('trip', SID, reply(SID, 117_000))
  expect(window()).toBe(1_000_000)
  recorder().onMessage('trip', 'other', reply('other', 9_000))
  expect(window()).toBeUndefined()
})
