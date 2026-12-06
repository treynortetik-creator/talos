import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { effectiveRuntime, readSdkDefault, sdkDesktopPath } from '../../src/sdk-thread/default-runtime.ts'
import { workerConfigReaders } from '../../src/supervisor/worker-config.ts'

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
