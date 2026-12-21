// A lead that is starting (right after a fleet wake) is between launches: a TASK that arrives then uses the launch ceiling.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerAwaitingLaunch } from '../src/worker/files.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

function home(state: string, pane_pid: number) {
  const h = mkdtempSync(join(tmpdir(), 'wal-'))
  homes.push(h)
  writeFileSync(
    join(h, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: { lead: { state, session_id: null, tmux: 't-lead', pane_pid, cwd: h, error: null } },
    }),
  )
  return h
}

describe('workerAwaitingLaunch', () => {
  it('a starting lead (pane not yet up) is awaiting its launch', () => {
    expect(workerAwaitingLaunch(home('starting', 0), 'lead', 'cli', Date.now())).toBe(true)
  })
  it('a starting lead whose pane pid is already set is still awaiting', () => {
    expect(workerAwaitingLaunch(home('starting', 4242), 'lead', 'cli', Date.now())).toBe(true)
  })
  it('parked still is; a live lead is not', () => {
    expect(workerAwaitingLaunch(home('parked', 0), 'lead', 'cli', Date.now())).toBe(true)
    expect(workerAwaitingLaunch(home('live', 4242), 'lead', 'cli', Date.now())).toBe(false)
  })
})

describe('workerAwaitingLaunch, the other registry', () => {
  it('a CLI-owned lead whose SDK entry is starting is not awaiting the CLI launch', () => {
    const h = home('parked', 0)
    const e = { state: 'starting', session_id: null, tmux: 't-lead', pane_pid: 0, cwd: h, error: null }
    writeFileSync(join(h, 'sdk-workers.json'), JSON.stringify({ v: 1, threads: { lead: e } }))
    expect(workerAwaitingLaunch(h, 'lead', 'cli', Date.now())).toBe(false)
  })
  it('an SDK-owned lead that is starting is awaiting its launch', () => {
    const h = home('off', 0)
    const e = { state: 'starting', session_id: null, tmux: 't-lead', pane_pid: 0, cwd: h, error: null }
    writeFileSync(join(h, 'sdk-workers.json'), JSON.stringify({ v: 1, threads: { lead: e } }))
    expect(workerAwaitingLaunch(h, 'lead', 'sdk', Date.now())).toBe(true)
  })
})

describe('ppidViaPs', () => {
  // skip: /proc exists only on Linux
  it.skipIf(process.platform !== 'linux')('reads the parent from /proc, never spawning ps', async () => {
    const { ppidViaPs } = await import('../src/permission/always-tools.ts')
    // a ps that lies: if it were spawned, the answer would be 99999 (or the marker would exist)
    const bin = mkdtempSync(join(tmpdir(), 'wal-ps-'))
    homes.push(bin)
    const marker = join(bin, 'ran')
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\ntouch ${marker}\necho 99999\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      expect(ppidViaPs(process.pid)).toBe(process.ppid)
      expect(ppidViaPs(2 ** 22 + 12345)).toBeUndefined()
      expect(existsSync(marker)).toBe(false)
    } finally {
      process.env.PATH = path
    }
  })
})
