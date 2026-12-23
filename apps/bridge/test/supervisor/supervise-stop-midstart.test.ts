// The owner's Stop during a slow start of Main is taken at once (#499, #981). It runs the real `cmdSupervise` on the Mac app's home, Main
// on the SDK, with a stand-in `claude` that takes the SDK's initialize request and answers it only when the test says so. The Stop has to
// be claimed and applied while that answer is still owed: with the polling in cli.ts `attachWhilePolling` removed, or with
// `mainControlPoll` passing over a request while another is being applied, it waits for the initialization (up to MAIN_INIT_MS).
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { MainStatus } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { desktopJsonPath, macAppHome } from '../../src/app-managed.ts'
import { MAIN_APP_PANE_FILE } from '../../src/main-wake.ts'
import { folderHash, profileFile } from '../../src/sdk-thread/host-gate.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { queueControl } from '../../src/supervisor/control-file.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'

/** How long a Stop may take to be applied: the supervisor looks every second. Far under MAIN_INIT_MS (15 min). */
const TAKEN_MS = 10_000
const ID = '11111111-2222-4333-8444-555555555555'

const roots: string[] = []
const platformWas = superviseHost.platform
const SIGNALS = ['SIGINT', 'SIGTERM'] as const
const sdkVersionWas = process.env.CLAUDE_AGENT_SDK_VERSION
const handlersWas = SIGNALS.map((s) => process.listeners(s))
beforeEach(() => {
  superviseHost.platform = 'darwin'
})
afterEach(() => {
  superviseHost.platform = platformWas
  // the real SDK query sets it in this process
  if (sdkVersionWas === undefined) delete process.env.CLAUDE_AGENT_SDK_VERSION
  else process.env.CLAUDE_AGENT_SDK_VERSION = sdkVersionWas
  // the supervisor registers both handlers once per run: the one that did not fire is still there
  SIGNALS.forEach((s, i) => {
    for (const l of process.listeners(s)) if (!handlersWas[i]?.includes(l)) process.removeListener(s, l as never)
  })
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

/** The Mac app's home with Main on the SDK, everything the app writes for its start, and the slow `claude`. */
function world(startOnLaunch: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sup-midstart-')))
  roots.push(root)
  const userHome = join(root, 'user')
  const home = macAppHome(userHome)
  const agent = join(root, 'agent')
  const put = (path: string, text: string, mode = 0o600) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    chmodSync(path, mode)
  }
  mkdirSync(agent, { recursive: true })
  const asked = join(root, 'init-asked')
  const answer = join(root, 'init-answer')
  const claude = join(root, 'claude')
  put(
    claude,
    `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs')
if (process.argv[2] === 'agents') {
  console.log('[]')
  process.exit(0)
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const ask = JSON.parse(line)
  if (ask.request?.subtype !== 'initialize') return
  writeFileSync(${JSON.stringify(asked)}, '')
  const timer = setInterval(() => {
    if (!existsSync(${JSON.stringify(answer)})) return
    clearInterval(timer)
    const response = { commands: [], models: [], account: { apiProvider: 'firstParty', subscriptionType: 'max' } }
    console.log(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: ask.request_id, response },
    }))
  }, 50)
}).on('close', () => process.exit(0))
`,
    0o700,
  )
  put(desktopJsonPath(userHome), JSON.stringify({ main: { runtime: 'sdk' } }))
  put(
    join(home, SUPERVISOR_FILES.config),
    JSON.stringify({
      agent_dir: agent,
      claude_path: claude,
      args: [],
      session: { id: ID },
      start_on_launch: startOnLaunch,
    }),
  )
  const facts = join(home, 'sdk-host')
  put(join(facts, 'login-env.json'), JSON.stringify({ HOME: userHome, PATH: '/usr/bin:/bin' }))
  put(join(facts, 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  put(profileFile(home, folderHash(agent)), JSON.stringify({ folder: agent, sandbox: { enabled: false }, env: {} }))
  put(join(home, MAIN_APP_PANE_FILE), JSON.stringify({ active: 'sdk', pane_pid: 0, at: Date.now() }))
  const status = (): Partial<MainStatus> => {
    try {
      return JSON.parse(readFileSync(join(home, SUPERVISOR_FILES.status), 'utf8')) as MainStatus
    } catch {
      return {}
    }
  }
  const log = () => {
    try {
      return readFileSync(join(home, SUPERVISOR_FILES.log), 'utf8')
    } catch {
      return ''
    }
  }
  return {
    home,
    log,
    status,
    initAsked: () => existsSync(asked),
    control: join(home, SUPERVISOR_FILES.control),
    stopped: join(home, SUPERVISOR_FILES.stopped),
    /** Runs the supervisor around `body`, and always ends it: the initialization is answered first, so a start still open can finish. */
    async supervise(body: () => Promise<void>) {
      const before = process.listenerCount('SIGTERM')
      const run = cmdSupervise({ home, userHome } as never, [], { out: () => {}, err: () => {} } as never)
      try {
        await body()
      } finally {
        writeFileSync(answer, '')
        // the signal handlers are the last thing it sets up: a SIGTERM before them would be lost
        await waitFor(() => process.listenerCount('SIGTERM') > before, 20_000, 'the supervisor’s signal handlers')
        process.emit('SIGTERM')
        await run
      }
    },
  }
}

/** The owner's Stop is claimed, recorded and applied, with the initialization still unanswered (only `supervise`'s end answers it). */
async function stopIsTaken(w: ReturnType<typeof world>) {
  expect(w.status().phase).toBe('starting')
  expect(await queueControl(w.home, 'stop', Date.now())).toBe(true)
  await waitFor(() => !existsSync(w.control), TAKEN_MS, 'the Stop claimed while Main was still starting')
  await waitFor(() => w.status().phase === 'stopped', TAKEN_MS, 'Main stopped while it was still starting')
  expect(w.status().stopReason).toBe('user')
  expect(existsSync(w.stopped)).toBe(true)
}

it(
  'a Stop while the supervisor’s own start of Main waits for a slow initialization is taken before it finishes',
  async () => {
    const w = world(true)
    await w.supervise(async () => {
      await waitFor(w.initAsked, 20_000, 'Main’s child asked to initialize')
      await stopIsTaken(w)
    })
    expect(w.status()).toMatchObject({ phase: 'stopped', stopReason: 'user' })
  },
  t(90_000),
)
