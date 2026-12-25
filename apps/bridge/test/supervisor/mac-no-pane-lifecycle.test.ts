// On the Mac app's home the app owns the pane threads and workers.json (its WorkerManager): the launchd supervisor runs Main and the SDK
// runner only. A pane lifecycle there refused every thread and wrote its own view (`failed`, pane_pid 0, its own pid) over the app's
// workers.json every pass, so the file flapped between the two writers and the owner's messages fell back to Main (2026-12-06).

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_FILES } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { processStartTime } from '../../src/proc-identity.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { macAppHome } from '../../src/supervisor/main-config.ts'
import { workerDir } from '../../src/worker/files.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Runs the supervisor until `seen` finds what it waits for in the log's text, its 1 s timers twenty times faster, then ends it as launchd would. */
async function runUntil(home: string, userHome: string, seen: (log: string) => boolean, io: object = {}) {
  const was = superviseHost.platform
  const realSet = globalThis.setInterval
  superviseHost.platform = 'darwin'
  let ticks = 0
  globalThis.setInterval = ((fn: () => void, ms = 0) =>
    realSet(() => {
      ticks++
      fn()
    }, ms / 20)) as typeof setInterval
  try {
    const run = cmdSupervise({ home, userHome } as never, [], { out: () => {}, err: () => {}, ...io } as never)
    const log = join(home, SUPERVISOR_FILES.log)
    await waitFor(() => existsSync(log) && seen(readFileSync(log, 'utf8')), 20_000, 'the log line')
    const from = ticks
    await waitFor(() => ticks >= from + 6, 20_000, 'six more ticks')
    const text = readFileSync(log, 'utf8')
    process.emit('SIGTERM')
    return { code: await run, log: text }
  } finally {
    superviseHost.platform = was
    globalThis.setInterval = realSet
  }
}

/** The Mac app's home with an agent folder, and a supervisor that starts nothing by itself. */
function appHome() {
  const userHome = mkdtempSync(join(tmpdir(), 'mac-no-panes-'))
  dirs.push(userHome)
  const home = macAppHome(userHome)
  const agent = join(userHome, 'agent')
  mkdirSync(agent, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, start_on_launch: false }))
  return { home, userHome }
}

describe('supervise on the Mac app home', () => {
  it(
    'builds no pane lifecycle: it never writes workers.json, leaves a pane thread’s wake for the app, and says why once',
    async () => {
      const { home, userHome } = appHome()
      writeFileSync(
        join(home, 'config.json'),
        JSON.stringify({
          threads: [
            {
              id: 'talos',
              name: 'Talos',
              kind: 'fixed',
              order: 1,
              notify: 'all',
              archived: false,
              created_at: '2026-12-01T00:00:00.000Z',
              session: 'dedicated',
            },
          ],
          dedicated: { enabled: true },
        }),
      )
      // a pane thread's wake (the hub's request for the app's pane) is the app's to take, never this supervisor's
      const wake = join(workerDir(home, 'talos'), WORKER_FILES.wake)
      mkdirSync(workerDir(home, 'talos'), { recursive: true })
      writeFileSync(wake, JSON.stringify({ thread_id: 'talos', action: 'pointer', at: new Date().toISOString() }))
      const { code, log } = await runUntil(home, userHome, (l) => l.includes('pane_lifecycle_off'))
      expect(code).toBe(143) // stopped by a SIGTERM no owner Stop asked for: non-zero, so launchd restarts it (#1277)
      expect(log).toContain('supervisor_start')
      expect(existsSync(wake)).toBe(true)
      expect(existsSync(join(home, 'workers.json'))).toBe(false)
      expect(log.match(/pane_lifecycle_off/g)?.length).toBe(1)
    },
    t(60_000),
  )

  it(
    'a lock whose own start time cannot be read is noted once and is not a lost lock: Main keeps running',
    async () => {
      const { home, userHome } = appHome()
      let started = false
      const { code, log } = await runUntil(home, userHome, (l) => (started = l.includes('supervisor_start')), {
        lockStartOf: (pid: number) => (started && pid === process.pid ? null : processStartTime(pid)),
      })
      expect(log).not.toContain('lock_lost')
      expect(log.match(/lock_check_unknown/g)?.length).toBe(1)
      expect(code).toBe(143) // ended by the signal, not by a lost lock
    },
    t(60_000),
  )
})
