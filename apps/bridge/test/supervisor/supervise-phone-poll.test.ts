// #2181: the running supervisor really asks the relay for the owner's restart tap (cli.ts `watchPhoneRestarts`), and stops asking at
// quit (`stopPhoneRestarts()`). It runs the real `cmdSupervise` on the Mac app's home against a relay stand-in that counts the asks:
// with the call removed from cli.ts no ask ever arrives, and with the stop removed from quit the poll timer is left running.
import { afterEach, expect, it } from 'bun:test'
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HELPER_POLL_MS } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { agentLockPath, loadFlock, macAppHome } from '../../src/app-managed.ts'
import { paths } from '../../src/config.ts'
import { newStoredKey, writeKeyFile } from '../../src/keys.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

it(
  'asks the relay for the owner’s restart tap on its own timer, and stops that timer when it quits',
  async () => {
    const userHome = mkdtempSync(join(tmpdir(), 'sup-poll-'))
    dirs.push(userHome)
    const home = macAppHome(userHome)
    const agent = join(userHome, 'agent')
    mkdirSync(agent, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, start_on_launch: false }))
    writeKeyFile(paths(home).bridgeKey, await newStoredKey())
    // the relay stand-in: counts the supervisor's asks for a tap and has none to give
    const asks: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) => {
        asks.push(`${req.method} ${new URL(req.url).pathname}`)
        return Response.json({ tap: null })
      },
    })
    writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=http://127.0.0.1:${server.port}\n`)
    // the Mac app holds its agent lock while it runs the agent: only then is a restart offered for a pane the app runs
    const lock = agentLockPath(userHome)
    mkdirSync(dirname(lock), { recursive: true })
    writeFileSync(lock, '')
    const fd = openSync(lock, constants.O_RDONLY)
    const flock = await loadFlock()
    expect(flock?.(fd, 2 | 4)).toBe(0) // LOCK_EX | LOCK_NB
    // the poll timer is the interval of HELPER_POLL_MS: note when it is made and when it is cleared
    const made: Array<Parameters<typeof clearInterval>[0]> = []
    const cleared = new Set<unknown>()
    const realSet = globalThis.setInterval
    const realClear = globalThis.clearInterval
    globalThis.setInterval = ((fn: () => void, ms?: number, ...a: unknown[]) => {
      const h = realSet(fn, (ms ?? 0) / 20, ...a)
      if (ms === HELPER_POLL_MS) made.push(h as never)
      return h
    }) as typeof setInterval
    globalThis.clearInterval = ((h: Parameters<typeof clearInterval>[0]) => {
      cleared.add(h)
      return realClear(h)
    }) as typeof clearInterval
    const was = superviseHost.platform
    superviseHost.platform = 'darwin'
    try {
      const run = cmdSupervise({ home, userHome } as never, [], { out: () => {}, err: () => {} } as never)
      const log = join(home, SUPERVISOR_FILES.log)
      await waitFor(
        () => existsSync(log) && readFileSync(log, 'utf8').includes('supervisor_start'),
        20_000,
        'the supervisor started',
      )
      await waitFor(() => asks.includes('POST /bridge/restart'), HELPER_POLL_MS * 3 + 10_000, 'an ask for the tap')
      expect(made).toHaveLength(1)
      process.emit('SIGTERM')
      await run
      expect(cleared.has(made[0])).toBe(true) // quit stopped the poll timer
    } finally {
      superviseHost.platform = was
      globalThis.setInterval = realSet
      globalThis.clearInterval = realClear
      for (const h of made) realClear(h) // whatever quit did not stop
      closeSync(fd)
      await server.stop(true)
    }
  },
  t(90_000),
)
