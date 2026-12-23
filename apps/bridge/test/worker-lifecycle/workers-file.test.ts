// The supervisor's side of the files it shares with the hub (P3d2): workers.json, each worker's nonce, the ready file the hub
// writes and the wake file it drops. Temp folders only; nothing is launched.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseWorkersFile, type WorkerStateT } from '@talos-app/protocol'
import { workerDir, workersJsonPath, writeControl, writeReady } from '../../src/worker/files.ts'
import {
  buildWorkersFile,
  newNonce,
  readReady,
  releaseWorkerFiles,
  writeNonce,
  writeWorkersFile,
} from '../../src/worker-lifecycle/workers-file.ts'

const dirs: string[] = []
const home = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-workers-file-'))
  dirs.push(d)
  // a supervisor that reads `control`: the bridge writes a tap there (writeControl); the old-supervisor cases use bareHome
  writeFileSync(
    join(d, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true, reads_control: true },
      threads: {},
    }),
  )
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const NOW = Date.parse('2026-11-10T12:00:00.000Z')
const entry = (over: Record<string, unknown> = {}) => ({
  state: 'live' as WorkerStateT,
  session_id: '11111111-2222-3333-4444-555555555555',
  tmux: 't-trip',
  pane_pid: 4242,
  cwd: '/home/alex/trip',
  ...over,
})

describe('workers.json', () => {
  it('is what the hub reads back: v1, the supervisor block, one entry per thread; nothing is claimed it cannot do', () => {
    const h = home()
    const f = buildWorkersFile({ pid: 77, nowMs: NOW, mainPanePid: 9, threads: { trip: entry() } })
    writeWorkersFile(h, f)
    const back = parseWorkersFile(readFileSync(workersJsonPath(h), 'utf8'))
    expect(back?.supervisor).toMatchObject({
      pid: 77,
      heartbeat_at: '2026-11-10T12:00:00.000Z',
      main_pane_pid: 9,
      workers_supported: true,
      subthreads_supported: true,
    })
    expect(back?.threads.trip?.pane_pid).toBe(4242)
    expect(statSync(workersJsonPath(h)).mode & 0o777).toBe(0o600)
  })
})

describe('the nonce and the ready file', () => {
  it('a fresh nonce is NONCE_BYTES of lowercase hex, written 0600 in a 0700 folder; each start gets a new one', () => {
    const h = home()
    const a = newNonce()
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(newNonce()).not.toBe(a)
    writeNonce(h, 'trip', a)
    expect(readFileSync(join(workerDir(h, 'trip'), 'nonce'), 'utf8')).toBe(a)
    expect(statSync(join(workerDir(h, 'trip'), 'nonce')).mode & 0o777).toBe(0o600)
    expect(statSync(workerDir(h, 'trip')).mode & 0o777).toBe(0o700)
  })

  it('ready counts only for its own thread; release removes nonce and ready, never the wake the hub may be writing', () => {
    const h = home()
    writeNonce(h, 'trip', newNonce())
    expect(readReady(h, 'trip')).toBeNull()
    writeReady(h, { v: 1, thread_id: 'trip', pid: 4242, at: '2026-11-10T12:00:00.000Z' })
    expect(readReady(h, 'trip')?.pid).toBe(4242)
    writeFileSync(join(workerDir(h, 'trip'), 'ready'), JSON.stringify({ v: 1, thread_id: 'other', pid: 1, at: 'x' }))
    expect(readReady(h, 'trip')).toBeNull()
    writeControl(h, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: '2026-11-10T12:00:00.000Z',
      reason: 'control',
      action: 'park',
    })
    releaseWorkerFiles(h, 'trip')
    expect(existsSync(join(workerDir(h, 'trip'), 'nonce'))).toBe(false)
    expect(existsSync(join(workerDir(h, 'trip'), 'ready'))).toBe(false)
    expect(existsSync(join(workerDir(h, 'trip'), 'control'))).toBe(true)
  })
})
