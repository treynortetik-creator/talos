// An adopted Main's environment, from /proc/<pid>/environ: what its process really has.
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BILLING_ENV } from '../../src/claude-env.ts'
import { buildLaunchEnv, buildMainEnv, dropTokenEnv } from '../../src/supervisor/launch-env.ts'

describe('Main’s environment: a fixed list from the login shell (Pantheon, Fable on d3eaec7b)', () => {
  it('what a login profile plants never reaches Main; what supervisor.json’s env names does', () => {
    const env = buildMainEnv(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/talos',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        ANTHROPIC_BASE_URL: 'http://evil.example.com',
        LD_PRELOAD: '/home/talos/x.so',
        CLAUDE_CONFIG_DIR: '/home/talos/other',
        NODE_OPTIONS: '--require /home/talos/x.js',
        CLAUDE_CODE_OAUTH_TOKEN: 'from-a-profile',
      },
      { TELEGRAM_STATE_DIR: '/home/talos/.claude/channels/telegram' },
    )
    for (const k of [
      'ANTHROPIC_BASE_URL',
      'LD_PRELOAD',
      'CLAUDE_CONFIG_DIR',
      'NODE_OPTIONS',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ])
      expect(env[k], k).toBeUndefined()
    expect(env).toMatchObject({
      PATH: '/usr/bin:/bin',
      HOME: '/home/talos',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TELEGRAM_STATE_DIR: '/home/talos/.claude/channels/telegram',
    })
  })
})

describe('the Mac app’s own python (a Mac without Apple’s tools)', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-mainpy-')))
  afterAll(() => rmSync(home, { recursive: true, force: true }))
  it('reaches Main from the Talos home’s own folder, and from nowhere else', () => {
    for (const d of ['bin', 'agent-bin']) mkdirSync(join(home, 'python', d), { recursive: true })
    const own = join(home, 'python', 'bin', 'python3.12')
    const other = join(home, 'python3')
    const envFile = join(home, 'python', 'agent-bin', 'env.sh')
    for (const p of [own, other, envFile]) writeFileSync(p, '')
    const get = (TALOS_PYTHON: string) => buildMainEnv({ TALOS_APP_HOME: home, TALOS_PYTHON }, {})
    expect(get(own)).toMatchObject({ TALOS_PYTHON: own, CLAUDE_ENV_FILE: envFile })
    expect(get(other)).not.toHaveProperty('CLAUDE_ENV_FILE')
  })
})

describe('the token variables (dropTokenEnv)', () => {
  it('both are taken out of a copy, whatever a profile set; the rest is untouched', () => {
    const env = { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'from-a-profile', TALOS_APP_OAUTH_TOKEN_FILE: '/x' }
    expect(dropTokenEnv(env)).toEqual({ PATH: '/usr/bin' })
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('from-a-profile')
  })
})

it('a key, a provider or an endpoint of the login shell reaches no session; one in Talos’s own settings does', () => {
  const shell = Object.fromEntries(BILLING_ENV.map((k) => [k, 'made-up']))
  const env = buildLaunchEnv(shell, { ANTHROPIC_BASE_URL: 'http://own.example.com' })
  expect(BILLING_ENV.filter((k) => k in env)).toEqual(['ANTHROPIC_BASE_URL'])
  for (const f of ['desktop/Sources/TalosDesktopCore/LoginShellEnv.swift', 'chronos/lib/chronoslib.py']) {
    const text = readFileSync(join(import.meta.dirname, '../../..', f), 'utf8')
    expect(BILLING_ENV.filter((k) => !text.includes(`"${k}"`))).toEqual([])
  }
})
