// An SDK thread's own `/` list: the runner writes the list its session has (initialization, then every `commands_changed` push) for the
// bridge (sdk-thread/command-share.ts), and a skill typed for the thread goes into that thread's stream as its own slash command.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, scriptedSdkQuery, sdkResult } from '@talos-app/testkit'
import { readThreadInventory } from '../../src/sdk-thread/command-share.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeControl } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }
const SKILL = { name: 'deploy-acme', description: 'Ship the acme site', argumentHint: '[env]' }

async function rig(
  commands: Array<{ name: string; description?: string; argumentHint?: string }>,
  turn = [sdkResult()],
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-threadcmds-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = scriptedSdkQuery([[], turn], { commands: commands as never })
  const w = createSdkRunner({
    home,
    threads: () => [SDK],
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sealOk: () => true,
    sessionSaved: () => true,
    newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => undefined,
    post: async () => 'sent',
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  await w.runner.restore()
  await w.runner.notify('trip') // a pointer starts the session
  await flush()
  sdk.last().finishTurn()
  await flush()
  expect(w.runner.stateOf('trip')).toBe('idle')
  const command = (text: string) =>
    writeControl(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: clock.iso(),
      reason: 'control',
      action: 'command',
      text,
    })
  const typed = () => sdk.last().inputs.map((m) => (m as { message: { content: string } }).message.content)
  const names = () => readThreadInventory(home, 'trip')?.commands.map((c) => c.name)
  return { home, sdk, w, command, typed, names }
}

describe('the thread runner shares the list its session has', () => {
  it('after the start, the file holds the SDK list: a skill is a user row run as a message, the fixed built-ins stand ahead', async () => {
    const x = await rig([{ name: 'compact' }, SKILL])
    const inv = readThreadInventory(x.home, 'trip')
    const row = inv?.commands.find((c) => c.name === 'deploy-acme')
    expect(row).toMatchObject({ source: 'user', route: 'message', description: 'Ship the acme site' })
    expect(inv?.commands.find((c) => c.name === 'compact')).toMatchObject({ source: 'builtin' })
    expect(inv?.commands.filter((c) => c.name === 'compact')).toHaveLength(1)
  })

  it('a skill sharing a built-in’s name never takes that row', async () => {
    const x = await rig([{ name: 'compact', description: 'a skill' }])
    expect(readThreadInventory(x.home, 'trip')?.commands.filter((c) => c.name === 'compact')).toMatchObject([
      { source: 'builtin' },
    ])
  })

  it('a commands_changed push replaces the list', async () => {
    const x = await rig(
      [SKILL],
      [{ type: 'system', subtype: 'commands_changed', commands: [{ name: 'fresh-skill' }] } as never, sdkResult()],
    )
    expect(x.names()).not.toContain('fresh-skill')
    x.command('/compact')
    await x.w.tick()
    await flush()
    x.sdk.last().finishTurn()
    await flush()
    expect(x.names()).toContain('fresh-skill')
    expect(x.names()).not.toContain('deploy-acme')
  })

  it('more than 400 rows are cut to 400, and a name that is no command name is dropped', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ name: `skill-${i}` }))
    const x = await rig([...many, { name: 'bad name with spaces' }, { name: '' }])
    const names = x.names() ?? []
    expect(names.length).toBeLessThanOrEqual(400)
    expect(names).not.toContain('bad name with spaces')
  })
})

describe('a skill typed in the thread', () => {
  it('goes into the thread’s stream as its own slash command, not as inbox text', async () => {
    const x = await rig([SKILL])
    x.command('/deploy-acme staging')
    await x.w.tick()
    await flush()
    expect(x.typed().at(-1)).toBe('/deploy-acme staging')
    expect(x.typed()).toEqual([WORKER_POINTER_TEXT, '/deploy-acme staging'])
  })

  it('a /logout row in the list cannot bypass the block, in any spelling', async () => {
    const x = await rig([{ name: 'logout', description: 'sign out' }, { name: 'LogIn' }, SKILL])
    for (const line of ['/logout', '/LOGOUT now', '/login', '/LogIn']) {
      x.command(line)
      await x.w.tick()
      await flush()
    }
    expect(x.typed()).toEqual([WORKER_POINTER_TEXT])
  })
})
