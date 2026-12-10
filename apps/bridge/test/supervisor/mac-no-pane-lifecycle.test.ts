// On the Mac app's home the app owns the pane threads and workers.json (its WorkerManager): the launchd supervisor runs Main and the SDK
// runner only. A pane lifecycle there refused every thread and wrote its own view (`failed`, pane_pid 0, its own pid) over the app's
// workers.json every pass, so the file flapped between the two writers and the owner's messages fell back to Main (2026-12-06).

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_FILES } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { macAppHome } from '../../src/supervisor/main-config.ts'
import { workerDir } from '../../src/worker/files.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function runFor(home: string, userHome: string, ms: number) {
  const was = superviseHost.platform
  superviseHost.platform = 'darwin'
  try {
    const run = cmdSupervise({ home, userHome } as never, [], { out: () => {}, err: () => {} } as never)
    const until = Date.now() + t(20_000)
    const log = join(home, SUPERVISOR_FILES.log)
    while (Date.now() < until && !(existsSync(log) && readFileSync(log, 'utf8').includes('supervisor_start')))
      await Bun.sleep(t(100))
    await Bun.sleep(ms)
    process.emit('SIGTERM')
    return await run
  } finally {
    superviseHost.platform = was
  }
}

describe('supervise on the Mac app home', () => {
  it(
    'builds no pane lifecycle: it never writes workers.json, leaves a pane thread’s wake for the app, and says why once',
    async () => {
      const userHome = mkdtempSync(join(tmpdir(), 'mac-no-panes-'))
      dirs.push(userHome)
      const home = macAppHome(userHome)
      const agent = join(userHome, 'agent')
      mkdirSync(agent, { recursive: true })
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, start_on_launch: false }))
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
      const code = await runFor(home, userHome, t(4_000))
      expect(code).toBe(143) // stopped by a SIGTERM no owner Stop asked for: non-zero, so launchd restarts it (#1277)
      const log = readFileSync(join(home, SUPERVISOR_FILES.log), 'utf8')
      expect(log).toContain('supervisor_start')
      expect(existsSync(wake)).toBe(true)
      expect(existsSync(join(home, 'workers.json'))).toBe(false)
      expect(log.match(/pane_lifecycle_off/g)?.length).toBe(1)
    },
    t(60_000),
  )
})
