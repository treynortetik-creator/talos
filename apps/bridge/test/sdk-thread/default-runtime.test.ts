import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { ConfigFile } from '../../src/config-file.ts'
import { effectiveRuntime, readSdkDefault, sdkDesktopPath } from '../../src/sdk-thread/default-runtime.ts'
import { workerConfigReaders } from '../../src/supervisor/worker-config.ts'
import { configSdkIds } from '../../src/worker/files.ts'

test('the owner choice takes precedence over fleet lead and the default', () => {
  for (const on of [true, false]) {
    for (const runtime of ['cli', 'sdk'] as const)
      expect(effectiveRuntime({}, { runtime, session_opts: { fleet_lead: true } }, on)).toBe(runtime)
    expect(effectiveRuntime({}, { session_opts: { fleet_lead: true } }, on)).toBe('cli')
    expect(effectiveRuntime({}, {}, on)).toBe(on ? 'sdk' : 'cli')
  }
})

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
test('desktop settings take precedence and worker reads audit only finished moves', () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-sdk-default-'))
  homes.push(home)
  const desktop = join(home, 'desktop.json')
  writeFileSync(desktop, '{"sdk_default":false}')
  expect(readSdkDefault({ sdk_default: true }, desktop)).toBe(false)
  const events: unknown[] = []
  const readers = () =>
    workerConfigReaders(
      home,
      home,
      () => ({ agentDir: home, workers: true }) as never,
      (e, f) => {
        if (e === 'sdk_default_set' || e === 'runtime_move') events.push([e, f])
      },
      () => ({}),
    )
  const r = readers()
  const write = (on: boolean) => {
    const settings = sdkDesktopPath(home)
    if (settings) {
      mkdirSync(dirname(settings), { recursive: true })
      writeFileSync(settings, JSON.stringify({ sdk_default: on }))
    }
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        sdk_default: on,
        dedicated: { enabled: true },
        default_thread: 'general',
        threads: [
          { id: 'trip', kind: 'fixed', session: 'dedicated' },
          { id: 'lead', kind: 'fixed', session: 'dedicated', session_opts: { fleet_lead: true } },
        ],
      }),
    )
  }
  write(false)
  r.threads()
  for (const on of [true, false, true]) {
    write(on)
    expect(r.threads()?.[0]?.runtime ?? 'cli').toBe(on ? 'sdk' : 'cli')
  }
  r.auditMove('worker_handed_to_sdk', { thread: 'trip' })
  r.auditMove('worker_handed_to_sdk', { thread: 'trip' })
  readers().threads()
  expect(events).toEqual([
    ['sdk_default_set', { value: 'on', threads: '1' }],
    ['sdk_default_set', { value: 'off', threads: '1' }],
    ['sdk_default_set', { value: 'on', threads: '1' }],
    ['runtime_move', { thread: 'trip', from: 'cli', to: 'sdk', reason: 'sdk_default' }],
  ])
})

// The owner's desktop.json speaks for the app's own bridge home only. On 2026-12-06 a Mac with the app installed (sdk_default on) turned
// bridge tests red: ConfigFile and the worker files read the real ~/Library/Application Support/Talos/desktop.json for a test's temp home.
const ownerWithSdkOn = (env?: Record<string, string>) => {
  const user = mkdtempSync(join(tmpdir(), 'talos-sdk-user-'))
  homes.push(user)
  mkdirSync(dirname(desktopJsonPath(user)), { recursive: true })
  writeFileSync(desktopJsonPath(user), JSON.stringify({ sdk_default: true, ...(env ? { env } : {}) }))
  return user
}

test("desktop.json is the switch for the app's own home only, and only on a Mac", () => {
  const user = ownerWithSdkOn()
  const other = mkdtempSync(join(tmpdir(), 'talos-sdk-home-'))
  homes.push(other)
  expect(sdkDesktopPath(join(user, '.config', 'talos', 'app'), user, 'darwin')).toBe(desktopJsonPath(user))
  expect(sdkDesktopPath(other, user, 'darwin')).toBeUndefined()
  expect(sdkDesktopPath(join(user, '.config', 'talos', 'app'), user, 'linux')).toBeUndefined()
  const moved = ownerWithSdkOn({ TALOS_APP_HOME: '~/elsewhere' })
  expect(sdkDesktopPath(join(moved, 'elsewhere'), moved, 'darwin')).toBe(desktopJsonPath(moved))
  expect(sdkDesktopPath(join(moved, '.config', 'talos', 'app'), moved, 'darwin')).toBeUndefined()
})

// On a Mac this reads as the bridge does there (process.platform); configSdkIds reads the real user home, so a Mac with the app and
// sdk_default on is exactly the machine where this went red.
test("a test's temp home never takes the owner's sdk_default from desktop.json", () => {
  const user = ownerWithSdkOn()
  const home = mkdtempSync(join(tmpdir(), 'talos-sdk-home-'))
  homes.push(home)
  const base = loadExampleConfig('default') as Record<string, unknown> & { threads: unknown[] }
  const trip = {
    id: 'trip',
    name: 'Trip',
    kind: 'fixed',
    session: 'dedicated',
    archived: false,
    created_at: '2026-12-06T00:00:00.000Z',
  }
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ ...base, dedicated: { enabled: true }, threads: [...base.threads, trip] }),
    { mode: 0o600 },
  )
  const config = new ConfigFile(join(home, 'config.json'), {
    roots: { home: user, talosHome: home },
    log: { warn() {} },
  })
  config.load()
  expect(config.sdkDefault).toBe(false)
  expect([...configSdkIds(home)]).toEqual([])
})
