// Main's turn is over but a background agent it started still works. Moving Main to the terminal (or a changed --model) ends the SDK child
// and everything it runs, so it waits for the agent, as the app's own pane-to-SDK switch does.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fakeSdkQuery } from '@talos-app/testkit'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { MAIN_POINTER, MAIN_TURN_FILE, raiseMainWake } from '../../src/main-wake.ts'
import { folderHash, profileFile } from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { readSupervisorConfig } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { macMainHost } from '../../src/supervisor/main-mac-host.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { signInDriverFor } from '../../src/supervisor/signin-wiring.ts'
import { FakeHost } from '../supervisor/fake-main-host.ts'

const ID = '11111111-2222-3333-4444-555555555555'
const hostWas = superviseHost.platform
const roots: string[] = []
beforeEach(() => {
  superviseHost.platform = 'darwin'
})
afterEach(() => {
  superviseHost.platform = hostWas
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/** The Mac app's own home with Main on the SDK, and the facts the app writes for a start. */
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-bgswitch-')))
  roots.push(root)
  const userHome = join(root, 'user')
  const home = join(userHome, '.config', 'talos', 'app')
  const agent = join(root, 'agent')
  const facts = join(home, 'sdk-host')
  const desktop = desktopJsonPath(userHome)
  for (const d of [agent, join(facts, 'sandbox'), dirname(desktop)]) mkdirSync(d, { recursive: true })
  const setRuntime = (runtime: 'cli' | 'sdk') => writeFileSync(desktop, JSON.stringify({ main: { runtime } }))
  setRuntime('sdk')
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({ agent_dir: agent, claude_path: process.execPath, args: [], session: { id: ID } }),
  )
  writeFileSync(join(facts, 'login-env.json'), JSON.stringify({ HOME: userHome, PATH: '/usr/bin:/bin' }), {
    mode: 0o600,
  })
  writeFileSync(join(facts, 'seal-ok'), `ok ${Math.floor(Date.now() / 1000)}\n`)
  writeFileSync(
    profileFile(home, folderHash(agent)),
    JSON.stringify({ folder: agent, sandbox: { enabled: false }, env: {} }),
  )
  const sdk = fakeSdkQuery({})
  const clock = { s: 100 }
  const macSdk = macMainHost({ home, audit: () => {} })
  const deps: MainDeps = {
    host: new FakeHost(),
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: () => {},
    newSessionId: () => ID,
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, userHome),
    loginEnv: () => ({ ...(macSdk.loginEnv() ?? {}), TALOS_APP_HOME: home }),
    resolveClaude: () => process.execPath,
    sessionSaved: () => false,
    random: () => 0,
    now: () => clock.s,
    wallMs: () => clock.s * 1000,
    isDir: () => true,
    audit: () => {},
    publish: () => {},
    macSdk,
  }
  const runtime = (queryFn: SdkQueryFn = sdk.queryFn) =>
    new MainRuntime(home, deps, queryFn, undefined, { paneGone: async () => true })
  const setModel = (model: string) => {
    const file = join(home, 'supervisor.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), args: ['--model', model] }))
  }
  return { home, sdk, deps, clock, setRuntime, setModel, runtime }
}

const task = (subtype: string, more: Record<string, unknown>) => ({ type: 'system', subtype, session_id: ID, ...more })
const AGENT = { task_id: 'bg1', task_type: 'local_agent', subagent_type: 'researcher', description: 'compare quotes' }

/** Main ran a turn that started a background agent, and the turn has ended. */
async function agentRunning(w: ReturnType<typeof world>, job: Record<string, unknown> = AGENT) {
  const main = w.runtime()
  await main.attachOrStart(true)
  const child = w.sdk.last()
  child.init(ID)
  raiseMainWake(w.home)
  await main.tick()
  await flush()
  expect(JSON.stringify(child.inputs)).toContain(MAIN_POINTER)
  child.say(task('task_started', { ...job, is_backgrounded: true }))
  child.say(task('background_tasks_changed', { tasks: [job] }))
  child.assistant('I started an agent on it and will report back.')
  child.finishTurn()
  await flush()
  const look = async (times = 5) => {
    for (let i = 0; i < times; i++) {
      w.clock.s += 1
      await main.tick()
      await flush()
    }
  }
  const agentEnds = async () => {
    child.say(task('background_tasks_changed', { tasks: [] }))
    child.say(task('task_notification', { task_id: 'bg1', status: 'completed', summary: 'done', output_file: '/x' }))
    await flush()
  }
  return { main, child, look, agentEnds }
}

it('switching Main to the terminal waits for a background agent, then switches', async () => {
  const w = world()
  const { main, child, look, agentEnds } = await agentRunning(w)
  await look()
  w.setRuntime('cli') // Settings: run Main in the terminal
  await look()
  expect(child.closed).toBe(false) // the agent is still working
  await agentEnds()
  await look()
  expect(child.closed).toBe(true)
  expect(main.status().paneRunBy).toBe('app')
})

// ---- Main's report on the agent. The frames and their order are the pinned CLI's own (2.1.299, recorded against a stub API) ----

const reportResult = (more: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: ID,
  origin: { kind: 'task-notification' },
  num_turns: 1,
  result: 'Here is the report.',
  ...more,
})

for (const [name, change] of [
  ['the terminal', (w: ReturnType<typeof world>) => w.setRuntime('cli')],
  ['a changed --model', (w: ReturnType<typeof world>) => w.setModel('opus')],
] as const) {
  describe(`the report turn and ${name}`, () => {
    const waiting = async () => {
      const w = world()
      const a = await agentRunning(w)
      change(w)
      await a.look()
      expect(a.child.closed).toBe(false)
      const say = async (...msgs: Array<Record<string, unknown>>) => {
        for (const m of msgs) a.child.say(m as Parameters<typeof a.child.say>[0])
        await flush()
      }
      return { ...a, w, say }
    }

    it('waits for a report turn that has opened and said nothing yet, then goes ahead', async () => {
      const { child, look, agentEnds, say } = await waiting()
      await agentEnds()
      child.init(ID)
      await say(task('status', { status: 'requesting' }))
      await look(60) // the model takes a minute to answer
      expect(child.closed).toBe(false)
      child.assistant('Here is the report.')
      await flush()
      await look()
      expect(child.closed).toBe(false)
      await say(reportResult())
      await look()
      expect(child.closed).toBe(true)
    })

    // ---- the CLI says its own state: `running` until every report is out (the runs above say none, as a CLI without it) ----
  })
}

it("the owner's Stop ends Main at once, also while its report turn is open", async () => {
  const w = world()
  const { main, child, look, agentEnds } = await agentRunning(w)
  w.setRuntime('cli')
  await look()
  await agentEnds()
  child.init(ID)
  await flush()
  await look()
  expect(child.closed).toBe(false)
  await main.stop({ quiet: true })
  expect(child.closed).toBe(true)
})

it('a sign-in card finished while Main works does not cut the job: Main restarts once it is idle, once', async () => {
  const w = world()
  const main = w.runtime()
  await main.attachOrStart(true)
  const child = w.sdk.last()
  let exit: number | null = null
  let token = 'old'
  const signIn = signInDriverFor({
    home: w.home,
    env: () => ({}),
    claude: () => join(w.home, 'no-claude-here'),
    main,
    stoppedFlag: join(w.home, 'stopped'),
    runtime: () => 'sdk',
    login: () => ({
      rows: () => ['visit: https://claude.ai/oauth/authorize?code=true&state=abc123', 'Paste code here if prompted > '],
      write: () => true,
      alive: () => exit === null,
      exitCode: () => exit,
      kill: () => {},
      pid: null,
    }),
    probe: async () => true,
    tokenStamp: () => token,
    threads: () => [],
    workers: { entry: () => undefined, restart: async () => {} },
    audit: () => {},
    startLogins: true,
  })
  expect(signIn.expired()).toBe('card')
  await signIn.tick()
  for (let i = 0; i < 1000 && signIn.link() === null; i++) await Bun.sleep(5)
  // the login works again, and Main starts on the owner's next message
  raiseMainWake(w.home)
  await main.tick()
  await flush()
  child.assistant('Booking the flights now.')
  await flush()
  // only now the owner finishes the card
  expect(await signIn.submitCode('GoodCode1234567890#state')).toEqual({ ok: true })
  token = 'new'
  exit = 0
  await signIn.settled()
  w.clock.s += 12 * 60 // a long job is waited for as well
  await signIn.tick()
  expect(child.closed).toBe(false)
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(true) // a crash now would still be continued
  expect(signIn.expired()).toBe(null) // the old login fails once more: no second card
  child.finishTurn()
  await flush()
  await signIn.tick()
  expect(child.closed).toBe(true)
  expect(main.status().phase).toBe('running')
  w.sdk.last().finishTurn()
  await flush()
  await signIn.tick()
  expect(w.sdk.children).toHaveLength(2)
  await main.stop({ quiet: true })
})
