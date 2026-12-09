// A thread agent's context meter shows the window its own status line reported (workers/<thread>/context.json), not a guess from the
// model's name: a plain model name can run 1M. The feed is driven directly (router/worker-context.ts) with a real transcript and
// context file in a temp folder and a clock moved by hand; a file that does not hold falls back to the old guess.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type SessionStateT, USAGE_FILE_MAX_BYTES, type WorkersFileT, workerContextPath } from '@talos-app/protocol'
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

  test('with no context file the answer is today’s guess: 200k for a plain name below 200k', () => {
    const s = setup(50_000)
    expect(s.tick()[0]?.context).toEqual({ tokens: 50_000, window: 200_000, percent: 25 })
  })

  test('another session’s file, a file from the future and a bad window all fall back to the guess', () => {
    const guess = { tokens: 50_000, window: 200_000, percent: 25 }
    const a = setup(50_000)
    a.writeCtx({ session_id: 'a2b3c4d5-0000-4000-8000-000000000000' })
    expect(a.tick()[0]?.context).toEqual(guess)
    const b = setup(50_000)
    b.writeCtx({}, NOW + 3_600_000)
    expect(b.tick()[0]?.context).toEqual(guess)
    const c = setup(50_000)
    c.writeCtx({ window: 999 })
    expect(c.tick()[0]?.context).toEqual(guess)
    const d = setup(50_000)
    d.writeCtx({ window: '1000000' })
    expect(d.tick()[0]?.context).toEqual(guess)
  })

  test('tokens above the reported window: the reported size is not believed, today’s guess stands', () => {
    const s = setup(250_000)
    s.writeCtx({ window: 200_000 })
    expect(s.tick()[0]?.context).toEqual({ tokens: 250_000, window: 1_000_000, percent: 25 })
  })

  test('an oversized file and a link are not read', () => {
    const guess = { tokens: 50_000, window: 200_000, percent: 25 }
    const big = setup(50_000)
    big.writeCtx({ pad: 'x'.repeat(USAGE_FILE_MAX_BYTES) })
    expect(big.tick()[0]?.context).toEqual(guess)
    const link = setup(50_000)
    const real = join(link.root, 'real.json')
    writeFileSync(real, JSON.stringify({ v: 1, session_id: SID, window: 1_000_000, at: (NOW - 60_000) / 1000 }))
    utimesSync(real, (NOW - 60_000) / 1000, (NOW - 60_000) / 1000)
    symlinkSync(real, link.ctxPath)
    expect(link.tick()[0]?.context).toEqual(guess)
  })

  test('a file that is not JSON is silent: the guess, no error', () => {
    const s = setup(50_000)
    writeFileSync(s.ctxPath, '{not json')
    expect(s.tick()[0]?.context).toEqual({ tokens: 50_000, window: 200_000, percent: 25 })
  })

  test('a new status line rewrites the file and the next tick sends the new window; an unchanged file sends nothing', () => {
    const s = setup(50_000)
    s.writeCtx({ window: 1_000_000 })
    expect(s.tick()[0]?.context?.window).toBe(1_000_000)
    expect(s.tick()).toEqual([])
    s.writeCtx({ window: 400_000, pad: 'longer' }, NOW - 30_000)
    expect(s.tick()[0]?.context).toEqual({ tokens: 50_000, window: 400_000, percent: 12.5 })
  })

  test('tokens equal to the reported window are believed; one more is not', () => {
    const at = setup(400_000)
    at.writeCtx({ window: 400_000 })
    expect(at.tick()[0]?.context).toEqual({ tokens: 400_000, window: 400_000, percent: 100 })
    const over = setup(400_001)
    over.writeCtx({ window: 400_000 })
    expect(over.tick()[0]?.context).toEqual({ tokens: 400_001, window: 1_000_000, percent: 40 })
  })

  test('a refusal for a time ahead of the clock is not remembered: once the clock catches up, the same file counts', () => {
    const s = setup(50_000)
    s.writeCtx({}, NOW + 3_600_000)
    expect(s.tick()[0]?.context).toEqual({ tokens: 50_000, window: 200_000, percent: 25 })
    s.clock.now = NOW + 3_600_000 // the clock was corrected; the file did not change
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

  test('when workers.json moves to the new session the old memory is dropped: the guess returns until its own file arrives', () => {
    const s = setup(190_000)
    s.writeCtx()
    s.tick()
    s.writeCtx({ session_id: OTHER, window: 1_000_000, pad: 'new' }, NOW - 30_000)
    s.transcript(OTHER, 190_000)
    ;(s.file.threads.trip as { session_id: string }).session_id = OTHER
    // the file already names the new session: its own file counts at once
    expect(s.tick()[0]?.context).toEqual({ tokens: 190_000, window: 1_000_000, percent: 19 })
    // a third session id with no file of its own: neither session's window is used
    const third = '0b1c2d3e-0000-4000-8000-000000000001'
    s.transcript(third, 190_000)
    ;(s.file.threads.trip as { session_id: string }).session_id = third
    expect(s.tick()[0]?.context).toEqual({ tokens: 190_000, window: 200_000, percent: 95 })
    s.writeCtx({ session_id: third, window: 1_000_000, pad: 'third' }, NOW - 20_000)
    expect(s.tick()[0]?.context).toEqual({ tokens: 190_000, window: 1_000_000, percent: 19 })
  })

  test('a thread that leaves workers.json forgets its window', () => {
    const s = setup(190_000)
    s.writeCtx()
    s.tick()
    const threads = s.file.threads
    s.file.threads = {}
    s.tick()
    s.file.threads = threads
    s.writeCtx({ session_id: OTHER, window: 200_000, pad: 'new' }, NOW - 30_000)
    expect(s.tick()[0]?.context).toEqual({ tokens: 190_000, window: 200_000, percent: 95 })
  })
})

test('restarting the feed after a pane clear preserves the last known context window', () => {
  const s = setup(190_000)
  s.writeCtx()
  const original = s.tick()[0]?.context
  expect(original?.percent).toBe(19)
  s.writeCtx({ session_id: 'a2b3c4d5-0000-4000-8000-000000000000', window: 200_000 })
  expect(s.tick()).toEqual([])
  const restarted = new WorkerContextFeed({
    claudeDir: () => join(s.root, 'claude'),
    talosHome: join(s.root, 'talos'),
    now: () => s.clock.now,
  })
  const sent: SessionStateT[] = []
  restarted.tick(
    s.file,
    () => true,
    (state) => sent.push(state),
  )
  expect(sent[0]?.context).toEqual(original)
})

test('a backward clock correction revalidates a previously accepted context reading', () => {
  const s = setup(50_000)
  s.writeCtx()
  let last = s.tick()[0]?.context
  expect(last?.percent).toBe(5)
  s.clock.now -= 3_600_000
  last = s.tick()[0]?.context ?? last
  const fresh = new WorkerContextFeed({
    claudeDir: () => join(s.root, 'claude'),
    talosHome: join(s.root, 'talos'),
    now: () => s.clock.now,
  })
  const sent: SessionStateT[] = []
  fresh.tick(
    s.file,
    () => true,
    (state) => sent.push(state),
  )
  expect(sent[0]?.context?.percent).toBe(25)
  expect(last).toEqual(sent[0]?.context)
})
