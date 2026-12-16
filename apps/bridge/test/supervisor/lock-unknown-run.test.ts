// #1747 wiring: the running supervisor's per-second lock check and the Main bridge's relaunch checks must treat a failed start-time probe
// as "unknown", never as another supervisor having taken over. The probe is injected (CliIO.lockStartOf, MainBridge's startOf); a revert
// of either call to the strict check turns these red.
import { afterEach, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { processStartTime } from '../../src/proc-identity.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { macAppHome } from '../../src/supervisor/main-config.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

it(
  'a supervisor whose ps fails for several ticks keeps running: no lock_lost, no quit; it ends only by its signal',
  async () => {
    const userHome = mkdtempSync(join(tmpdir(), 'lock-unknown-'))
    dirs.push(userHome)
    const home = macAppHome(userHome)
    const agent = join(userHome, 'agent')
    mkdirSync(agent, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, start_on_launch: false }))
    let broken = false
    const was = superviseHost.platform
    superviseHost.platform = 'darwin'
    try {
      const run = cmdSupervise({ home, userHome } as never, [], {
        out: () => {},
        err: () => {},
        lockStartOf: (pid: number) => (broken && pid === process.pid ? null : processStartTime(pid)),
      } as never)
      const log = join(home, SUPERVISOR_FILES.log)
      const until = Date.now() + t(20_000)
      while (Date.now() < until && !(existsSync(log) && readFileSync(log, 'utf8').includes('supervisor_start')))
        await Bun.sleep(t(100))
      broken = true // every tick's probe now fails
      await Bun.sleep(t(3_500)) // timing-ok: several 1 s ticks must pass with the probe failing
      const mid = readFileSync(log, 'utf8')
      process.emit('SIGTERM')
      const code = await run
      expect(mid).not.toContain('lock_lost')
      expect(mid.match(/lock_check_unknown/g)?.length).toBe(1)
      expect(code).toBe(143) // ended by the signal, not by a lost lock
    } finally {
      superviseHost.platform = was
    }
  },
  t(60_000),
)

it(
  'a supervisor whose ps is already failing at start looks again and starts anyway: never lock_lost at start-up',
  async () => {
    const userHome = mkdtempSync(join(tmpdir(), 'lock-unknown-start-'))
    dirs.push(userHome)
    const home = macAppHome(userHome)
    const agent = join(userHome, 'agent')
    mkdirSync(agent, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, start_on_launch: false }))
    const was = superviseHost.platform
    const before = process.listenerCount('SIGTERM')
    superviseHost.platform = 'darwin'
    try {
      const run = cmdSupervise({ home, userHome } as never, [], {
        out: () => {},
        err: () => {},
        // the probe fails for this process from the first look (takeLock itself reads the real one)
        lockStartOf: (pid: number) => (pid === process.pid ? null : processStartTime(pid)),
      } as never)
      const log = join(home, SUPERVISOR_FILES.log)
      let ended: number | null = null
      void run.then((c) => {
        ended = c
      })
      // the signal handlers are the last thing it sets up: until they are there it is still in its start-up checks
      const until = Date.now() + t(30_000)
      while (Date.now() < until && ended === null && process.listenerCount('SIGTERM') === before)
        await Bun.sleep(t(100))
      await Bun.sleep(t(1_500)) // timing-ok: a tick must pass with the probe still failing
      const text = existsSync(log) ? readFileSync(log, 'utf8') : ''
      if (ended === null) process.emit('SIGTERM')
      const code = await run
      expect(text).toContain('supervisor_start')
      expect(text).not.toContain('lock_lost')
      expect(code).toBe(143)
    } finally {
      superviseHost.platform = was
    }
  },
  t(90_000),
)
