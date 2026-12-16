// Run now spawns `chronos api start`, and Chronos hands the claude child only the identity variables it was given
// (scrubbed_env keeps USER, LOGNAME, SHELL, TMPDIR, CLAUDE_* from its caller). The clock run starts under launchd, which
// sets them. A bridge that spawned Chronos with just PATH/LANG/HOME made Run now fail with "Not logged in" (issue 1780):
// Claude Code finds its sign-in through the account name. These tests pin what the adapter's child receives.
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'

/** The account name from the password entry of the real uid, the way the clock runner's launchd gets it. */
const passwdName = () => spawnSync('/usr/bin/id', ['-un'], { encoding: 'utf8', env: {} }).stdout.trim()

/** The environment the adapter's child saw: a stand-in `chronos` that writes `env` out and prints a harmless answer. */
async function childEnv(inherit: Record<string, string>): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), 'talos-adapter-identity-'))
  const out = join(dir, 'env.txt')
  const bin = join(dir, 'chronos')
  writeFileSync(bin, `#!/bin/sh\n/usr/bin/env > '${out}'\necho '{}'\n`)
  chmodSync(bin, 0o755)
  const adapter = new ChronosAdapter({
    bin,
    timeoutMs: 20_000,
    env: { path: '/usr/bin:/bin', home: '/home/alex', tz: 'UTC' },
    inherit,
  })
  try {
    await adapter.raw(['start', 'job'], undefined, 20_000, true).catch(() => {})
  } finally {
    adapter.close()
  }
  const e: Record<string, string> = {}
  for (const line of readFileSync(out, 'utf8').split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) e[line.slice(0, i)] = line.slice(i + 1)
  }
  return e
}

test('the Chronos child carries the account identity the clock runner has', async () => {
  const name = passwdName()
  const e = await childEnv({ USER: 'impostor', LOGNAME: 'impostor', SHELL: '/bin/zsh', TMPDIR: '/var/folders/xx/T/' })
  expect(e.HOME).toBe('/home/alex')
  expect(e.USER).toBe(name)
  expect(e.LOGNAME).toBe(name)
  expect(e.SHELL).toBe('/bin/zsh')
  expect(e.TMPDIR).toBe('/var/folders/xx/T/')
})

test('the account name is the passwd entry, not an inherited USER (the #1567 rule)', async () => {
  const e = await childEnv({ USER: 'someone-else', LOGNAME: 'someone-else' })
  expect(e.USER).toBe(passwdName())
  expect(e.LOGNAME).toBe(passwdName())
})

test('with USER missing from the environment the name is still the passwd one, never "unknown"', async () => {
  const saved = process.env.USER
  delete process.env.USER
  try {
    const e = await childEnv({})
    expect(passwdName()).not.toBe('')
    expect(e.USER).toBe(passwdName())
    expect(e.LOGNAME).toBe(passwdName())
  } finally {
    if (saved !== undefined) process.env.USER = saved
  }
})

test('the identity list stays an allowlist: no token or key, no CLAUDE_CONFIG_DIR or XDG dir (the clock run has none)', async () => {
  const e = await childEnv({
    TALOS_RELAY_TOKEN: 'relay-secret',
    ANTHROPIC_API_KEY: 'sk-secret',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
    GH_TOKEN: 'gh-secret',
    CLAUDE_CONFIG_DIR: '/home/alex/.claude-alt',
    XDG_CONFIG_HOME: '/home/alex/.config',
    XDG_DATA_HOME: '/home/alex/.local/share',
  })
  expect(Object.keys(e).filter((k) => /TOKEN|KEY|SECRET/.test(k))).toEqual([])
  expect(e.CLAUDE_CONFIG_DIR).toBeUndefined()
  expect(e.XDG_CONFIG_HOME).toBeUndefined()
  expect(e.XDG_DATA_HOME).toBeUndefined()
})
