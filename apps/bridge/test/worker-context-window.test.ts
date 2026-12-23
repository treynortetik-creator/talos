// A thread agent's context meter shows the window its own status line reported (workers/<thread>/context.json), not a guess from the
// model's name: a plain model name can run 1M. The feed is driven directly (router/worker-context.ts) with a real transcript and
// context file in a temp folder and a clock moved by hand; a file that does not hold falls back to the old guess.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type SessionStateT, type WorkersFileT, workerContextPath } from '@talos-app/protocol'
import { transcriptPath, WorkerContextFeed } from '../src/router/worker-context.ts'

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

describe('a thread agent’s window is the one its status line reported', () => {
  test('a plain model name, 1M reported, 50k tokens: the window is 1,000,000 and the meter 5%', () => {
    const s = setup(50_000)
    s.writeCtx()
    expect(s.tick()[0]?.context).toEqual({ tokens: 50_000, window: 1_000_000, percent: 5 })
  })
})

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
