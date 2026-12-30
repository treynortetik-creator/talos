import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_FILES } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { macAppHome } from '../../src/supervisor/../app-managed.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { workerDir } from '../../src/worker/files.ts'
import { testTempDir } from '../temp-dirs.ts'

async function runUntilTick(home: string, userHome: string) {
  const was = superviseHost.platform
  const realSet = globalThis.setInterval
  superviseHost.platform = 'darwin'
  const listeners = process.listenerCount('SIGTERM')
  let tick!: () => void
  const ready = new Promise<void>((resolve) => {
    tick = resolve
  })
  globalThis.setInterval = ((fn: () => Promise<void>, ms = 0) =>
    realSet(
      async () => {
        await fn()
        if (ms === 1000 && process.listenerCount('SIGTERM') > listeners) tick()
      },
      ms === 1000 ? 50 : ms,
    )) as typeof setInterval
  try {
    const run = cmdSupervise({ home, userHome } as never, [], { out: () => {}, err: () => {} } as never)
    await Promise.race([
      ready,
      run.then((code) => {
        throw new Error(`Supervisor exited before its first tick with code ${code}`)
      }),
    ])
    process.emit('SIGTERM')
    return await run
  } finally {
    superviseHost.platform = was
    globalThis.setInterval = realSet
  }
}

/** The Mac app's home with an agent folder, and a supervisor that starts nothing by itself. */
function appHome() {
  const userHome = testTempDir('mac-no-panes-')
  const home = macAppHome(userHome)
  const agent = join(userHome, 'agent')
  mkdirSync(agent, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, start_on_launch: false }))
  return { home, userHome }
}

describe('supervise on the Mac app home', () => {
  it(
    'builds no pane lifecycle: it never writes workers.json, leaves a pane thread’s wake for the app, and exits for launchd to restart it',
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
      const code = await runUntilTick(home, userHome)
      expect(code).toBe(143) // stopped by a SIGTERM no owner Stop asked for: non-zero, so launchd restarts it (#1277)
      expect(existsSync(wake)).toBe(true)
      expect(existsSync(join(home, 'workers.json'))).toBe(false)
    },
    t(60_000),
  )
})
