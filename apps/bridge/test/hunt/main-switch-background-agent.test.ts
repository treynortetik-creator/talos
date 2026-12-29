// Main's turn is over but a background agent it started still works. Moving Main to the terminal (or a changed --model) ends the SDK child
// and everything it runs, so it waits for the agent, as the app's own pane-to-SDK switch does.
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fakeSdkQuery } from '@talos-app/testkit'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { MAIN_POINTER, raiseMainWake } from '../../src/main-wake.ts'
import { folderHash, profileFile } from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { macMainHost } from '../../src/supervisor/main-mac-host.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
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
  return { home, sdk, deps, clock, setRuntime, runtime }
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
