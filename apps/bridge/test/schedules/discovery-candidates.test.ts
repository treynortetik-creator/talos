// Dante's setup (2026-11-19, found by Lemnos): SETUP.md 9.1 (`./install.sh --with-chronos`) vendors Chronos to
// ~/.local/share/talos/chronos and runs it there, but discovery looked only on PATH and in ~/.local/share/chronos, so Schedules
// said "No scheduler" and told the owner to clone Chronos a second time. Discovery now also tries the folder the kit recorded,
// the kit's vendor folder and the copy in this checkout (apps/chronos).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeProgram } from '@talos-app/testkit'
import type { BridgeEnv } from '../../src/config.ts'
import { discover } from '../../src/schedules/discovery.ts'

let home = ''
let savedXdg: string | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'talos-disc-cand-'))
  // discover() reads the owner's config folder from XDG_CONFIG_HOME by default: a runner that sets it must not decide these tests
  savedXdg = process.env.XDG_CONFIG_HOME
  delete process.env.XDG_CONFIG_HOME
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedXdg
})

const VERSION = '{"api":1,"chronos":"0.5.1","session_runner":"talos","approval_required":true}'

/** A Chronos that answers discovery: `api version` with the API's JSON, `version` with its own line. */
function fakeChronos(dir: string): string {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  const bin = join(dir, 'bin', 'chronos')
  fakeProgram(
    bin,
    `#!/bin/sh\ncase "$1 $2" in\n  "api version") echo '${VERSION}' ;;\n  "version "*) echo 'chronos 0.5.1' ;;\n  *) echo '{}' ;;\nesac\n`,
  )
  return bin
}

const env = (o: Partial<BridgeEnv> = {}) =>
  ({
    scheduler: 'auto',
    chronosBin: undefined,
    chronosAutoDiscover: true,
    chronosConfig: undefined,
    schedulerTimeoutMs: 5000,
    chronosNow: undefined,
    pathDirs: [],
    userHome: home,
    ...o,
  }) as unknown as BridgeEnv
const deps = (o: Record<string, unknown> = {}) =>
  ({
    meta: { threadOf: () => undefined, offerAgeS: () => null },
    now: () => Date.now(),
    clockIso: () => new Date().toISOString(),
    bundledChronos: join(home, 'no-bundled-copy', 'bin', 'chronos'),
    ...o,
  }) as unknown as Parameters<typeof discover>[1]

describe('discover finds the Chronos a kit install set up', () => {
  test('in the kit vendor folder (SETUP.md 9.1): ready, never "not installed"', async () => {
    fakeChronos(join(home, '.local', 'share', 'talos', 'chronos'))
    const d = await discover(env(), deps())
    expect(d.state).toBe('ready')
  })

  test('in the folder the kit recorded', async () => {
    const dir = join(home, 'elsewhere', 'chronos')
    fakeChronos(dir)
    mkdirSync(join(home, '.config', 'talos'), { recursive: true })
    writeFileSync(join(home, '.config', 'talos', 'chronos-dir'), `${dir}\n`)
    expect((await discover(env(), deps())).state).toBe('ready')
  })

  test('the copy in this checkout, when nothing else is there and Chronos has a config; without one, not installed', async () => {
    const bin = fakeChronos(join(home, 'checkout', 'apps', 'chronos'))
    expect((await discover(env(), deps({ bundledChronos: bin }))).state).toBe('not_installed')
    mkdirSync(join(home, '.config', 'chronos'), { recursive: true })
    writeFileSync(join(home, '.config', 'chronos', 'config.json'), '{}')
    expect((await discover(env(), deps({ bundledChronos: bin }))).state).toBe('ready')
  })

  test('none anywhere: not installed, as before', async () => {
    expect((await discover(env(), deps())).state).toBe('not_installed')
  })
})
