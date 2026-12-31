import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contextText, type SessionStateT, type WorkersFileT, workerContextPath } from '@talos-app/protocol'
import { keepAskedWindow, transcriptPath, WorkerContextFeed } from '../src/router/worker-context.ts'
import { fitContext, SdkContextRecorder } from '../src/sdk-thread/context-meter.ts'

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

test('after /clear the last good window of the session workers.json names is kept: 190k stays 19%, not 95%', () => {
  const s = setup(190_000)
  s.writeCtx()
  expect(s.tick()[0]?.context).toEqual({ tokens: 190_000, window: 1_000_000, percent: 19 })
  s.writeCtx({ session_id: 'a2b3c4d5-0000-4000-8000-000000000000', window: 200_000, pad: 'new' }, NOW - 30_000)
  expect(s.tick()).toEqual([]) // nothing changed for the owner
})

test('after a restart or a rewind the first reply keeps the window this thread last had', () => {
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
  recorder().onMessage('trip', 'rewound', reply('rewound', 9_000))
  expect(window()).toBe(1_000_000)
})

test('the meter and the /context card say the same percent for the measured 152k chat (SDK and terminal)', () => {
  const card = (u: Parameters<typeof contextText>[0]) => /(\d+)% full/.exec(contextText(u) ?? '')?.[1]
  const cats = (max: number) => [
    { name: 'Messages', tokens: 152_000 },
    { name: 'Free space', tokens: max - 152_000, kind: 'free' },
  ]
  const usage = (max: number) => ({ totalTokens: 152_000, maxTokens: max, categories: cats(max) })
  const file = join(mkdtempSync(join(tmpdir(), 'ctx-window-')), 'sdk-context.json') // SDK, no message yet: the file holds 400k
  dirs.push(join(file, '..'))
  writeFileSync(file, JSON.stringify({ v: 1, session_id: SID, tokens: 152_000, window: 400_000, at: NOW }))
  const fit = fitContext(file, usage(1_000_000))
  expect([fit.maxTokens, fit.categories?.[1]?.tokens]).toEqual([400_000, 248_000])
  const r = new SdkContextRecorder({ home: '', now: () => NOW, file: () => file })
  const result = { type: 'result', session_id: SID, modelUsage: { m: { contextWindow: 1e6, inputTokens: 1 } } }
  r.onMessage('trip', SID, result as never)
  expect(JSON.parse(readFileSync(file, 'utf8')).window).toBe(400_000) // a result's 1M does not lift it
  r.setWindow('trip', SID, 1_000_000) // once the session names its window, that counts
  expect(fitContext(file, usage(1_000_000)).maxTokens).toBe(1_000_000)
  const s = setup(152_000) // terminal chat: the status line says 1M until /context has been read
  s.writeCtx()
  expect(s.tick()[0]?.context?.percent).toBe(15)
  keepAskedWindow(join(s.root, 'talos'), 'trip', s.file.threads.trip as never, 400_000)
  expect([`${s.tick()[0]?.context?.percent}`, card(usage(400_000)), card(fit)]).toEqual(['38', '38', '38'])
  s.transcript(SID, 500_000) // above the kept window: the status line's is tried before the guess
  expect(s.tick()[0]?.context?.percent).toBe(50)
  s.transcript(SID, 152_000)
  ;(s.file.threads.trip as { model?: string }).model = 'claude-sonnet-5-5' // a changed model: the kept window is stale
  expect(s.tick()[0]?.context?.percent).toBe(15)
  Object.assign(s.file.threads.trip as object, { runtime: 'sdk' }) // the transcript is newer than its own file: the window stays
  const own = { v: 1, session_id: SID, tokens: 1, window: 400_000, at: NOW - 120_000 }
  writeFileSync(join(s.root, 'talos', 'workers', 'trip', 'sdk-context.json'), JSON.stringify(own))
  expect(s.tick()[0]?.context?.percent).toBe(38)
})
