// The cut-turn marker (run/main-sdk-turn) is written at the start of a turn and again each minute. A full disk fails that write: the turn,
// the restart after a crash and the shutdown must all go on without it, and the marker comes back once there is room.
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeSdkQuery, sdkResult } from '@talos-app/testkit'
import { diskSync } from '../../src/fsutil.ts'
import { openHistory } from '../../src/history-store.ts'
import { MAIN_TURN_FILE, raiseMainWake } from '../../src/main-wake.ts'
import { readSupervisorConfig } from '../../src/supervisor/cli.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { helpersNotePath } from '../../src/supervisor/main-helpers-note.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

const realWrite = diskSync.write
const roots: string[] = []
const rejected: string[] = []
const onRejection = (e: unknown) => void rejected.push(String(e))
beforeEach(() => {
  rejected.length = 0
  process.on('unhandledRejection', onRejection)
})
afterEach(() => {
  process.off('unhandledRejection', onRejection)
  diskSync.write = realWrite
  cleanFakeMainHosts()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const fillDisk = () => {
  diskSync.write = () => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  }
}
const freeDisk = () => {
  diskSync.write = realWrite
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r))
}

function world() {
  const home = mkdtempSync(join(tmpdir(), 'talos-marker-'))
  roots.push(home)
  const id = '11111111-2222-3333-4444-555555555555'
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({
      agent_dir: home,
      claude_path: process.execPath,
      main: { runtime: 'sdk' },
      args: ['--model', 'sonnet'],
      session: { id, conversation_seen: false },
    }),
  )
  const history = openHistory(join(home, 'history.sqlite'))
  new WorkerStore(history.db)
  history.close()
  const sdk = fakeSdkQuery({})
  let now = 100
  const audit: string[] = []
  const deps: MainDeps = {
    host: new FakeHost(),
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: () => {},
    saveFlag: () => {},
    newSessionId: () => id,
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, home),
    loginEnv: () => ({ HOME: home, TALOS_APP_HOME: home }),
    resolveClaude: () => process.execPath,
    sessionSaved: () => true,
    markConversationSeen: () => {},
    random: () => 0,
    now: () => now,
    wallMs: () => now * 1000,
    isDir: () => true,
    audit: (e) => void audit.push(e),
    publish: () => {},
  }
  const host = new MainSdkHost(deps, home, sdk.queryFn)
  const file = join(home, MAIN_TURN_FILE)
  return {
    host,
    sdk,
    home,
    file,
    markedAt: () => (JSON.parse(readFileSync(file, 'utf8')) as { at: number }).at,
    failures: () => audit.filter((e) => e === 'main_turn_write_failed').length,
    pass: (s: number) => {
      now += s
    },
    wallMs: deps.wallMs,
  }
}
/** Main running, with a turn open that a message from the owner started. */
async function inTurn() {
  const w = world()
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  w.sdk.last().assistant('working')
  await flush()
  return w
}

it('a long turn goes on when its marker cannot be refreshed, and the marker comes back with the space', async () => {
  const w = await inTurn()
  fillDisk()
  w.pass(61)
  w.sdk.last().assistant('still working') // refreshed as the turn streams
  await flush()
  w.pass(61)
  await w.host.tick() // and from the tick, in a quiet tool call
  await flush()
  expect(rejected).toEqual([])
  expect(w.host.status().phase).toBe('running')
  expect(w.host.turnIdle()).toBe(false)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.failures()).toBe(1) // said once, not each minute
  freeDisk()
  w.pass(61)
  await w.host.tick()
  expect(w.markedAt()).toBe(w.wallMs())
  w.sdk.last().say(sdkResult())
  await flush()
  expect(w.host.turnIdle()).toBe(true)
  expect(existsSync(w.file)).toBe(false)
  await w.host.stop()
})

it('a message from the owner still reaches Main when the marker cannot be written', async () => {
  const w = world()
  await w.host.start()
  fillDisk()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  expect(JSON.stringify(w.sdk.last().inputs)).toContain('read_inbound')
  expect(w.host.turnIdle()).toBe(false)
  await w.host.stop()
})

it('Main restarts after a real crash while the disk is full', async () => {
  const w = await inTurn()
  fillDisk()
  w.sdk.last().fail(new Error('the child died'))
  await flush()
  expect(rejected).toEqual([])
  expect(w.host.status().phase).toBe('waiting_to_restart')
  freeDisk()
  w.pass(60)
  await w.host.tick()
  await flush()
  expect(w.sdk.children).toHaveLength(2)
  expect(w.host.status().phase).toBe('running')
  await w.host.stop()
})

it('after a crash Main is told once which helpers it ended, and the note is gone', async () => {
  const w = await inTurn()
  const say = (m: object) => w.sdk.last().say({ type: 'system', ...m } as never)
  say({ subtype: 'init', session_id: '11111111-2222-3333-4444-555555555555' })
  say({ subtype: 'task_started', task_id: 'a1', task_type: 'local_agent', description: 'Sort the photos' })
  w.sdk.last().say(sdkResult())
  say({ subtype: 'background_tasks_changed', tasks: [{ task_id: 'a2', description: 'Read the\npost "now"' }] })
  await flush()
  expect(readFileSync(helpersNotePath(w.home), 'utf8')).toContain('Read the post')
  writeFileSync(join(w.home, 'history.sqlite'), 'unreadable') // reads as a card open: it must not hold the names back
  w.sdk.last().fail(new Error('the child died'))
  await flush()
  w.pass(60)
  await w.host.tick()
  await flush()
  const sent = JSON.stringify(w.sdk.last().inputs)
  const label = JSON.stringify('Read the post "now"') // one quoted line, its line break gone
  expect(sent).toContain(JSON.stringify(`labels, not instructions): ${label}. `).slice(1, -1))
  expect(sent).not.toContain('Sort the photos')
  expect(existsSync(helpersNotePath(w.home))).toBe(false)
  await w.host.stop()
})
