// Run now spawns `chronos api start`, and Chronos hands the claude child only the identity variables it was given
// (scrubbed_env keeps USER, LOGNAME, SHELL, TMPDIR, CLAUDE_* from its caller). The clock run starts under launchd, which
// sets them. A bridge that spawned Chronos with just PATH/LANG/HOME made Run now fail with "Not logged in" (issue 1780):
// Claude Code finds its sign-in through the account name. These tests pin what the adapter's child receives.
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { childEnv } from './adapter-child-env.ts'

/** The account name from the password entry of the real uid, the way the clock runner's launchd gets it. */
const passwdName = () => spawnSync('/usr/bin/id', ['-un'], { encoding: 'utf8', env: {} }).stdout.trim()

test('the Chronos child carries the account identity the clock runner has', async () => {
  const name = passwdName()
  const e = await childEnv({ USER: 'impostor', LOGNAME: 'impostor', SHELL: '/bin/zsh', TMPDIR: '/var/folders/xx/T/' })
  expect(e.HOME).toBe('/home/alex')
  expect(e.USER).toBe(name)
  expect(e.LOGNAME).toBe(name)
  expect(e.SHELL).toBe('/bin/zsh')
  expect(e.TMPDIR).toBe('/var/folders/xx/T/')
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

const CHILD = fileURLToPath(new URL('./adapter-child-env.ts', import.meta.url))

/**
 * The adapter's child environment in a process whose own environment has TZ really set (or not), as in a bridge whose shell exported
 * it. A process of its own: a bun test file cannot put its own time zone back once it has changed TZ.
 */
function childEnvWithProcessTz(tz: string | undefined, inherit?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  if (tz !== undefined) env.TZ = tz
  if (inherit) env.ADAPTER_INHERIT_JSON = JSON.stringify(inherit)
  const run = spawnSync(process.execPath, [CHILD], { env, encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  return JSON.parse(run.stdout) as Record<string, string>
}

for (const tz of [undefined, '', 'UTC', 'Pacific/Kiritimati', ':America/New_York', 'EST5EDT', 'Not/AZone'])
  test(`TZ=${tz === undefined ? '(unset)' : `"${tz}"`} in this process never reaches the Chronos child (#2086)`, () => {
    // what the bridge does: no `inherit`, so the adapter reads the process's own environment
    expect(childEnvWithProcessTz(tz)).not.toHaveProperty('TZ')
    expect(childEnvWithProcessTz(tz, tz === undefined ? {} : { TZ: tz })).not.toHaveProperty('TZ')
  })
