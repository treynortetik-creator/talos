import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPid, t, waitForPid } from '@talos-app/testkit'
import { explainEnv } from '../src/permission/explainer.ts'
import { createUsageRunner, usageArgv } from '../src/usage/spend-runner.ts'
import { fixture, waitFor } from './helpers.ts'
import { testTempDir } from './temp-dirs.ts'

const FAKE = fixture('fake-usage-claude.sh')
let dir = ''
test('the usage probe runs without session credentials or tools', () => {
  const args = usageArgv()
  expect(args).toContain('--safe-mode')
  expect(args).toContain('--no-session-persistence')
  expect(args).toContain('--tools')
  expect(args[args.indexOf('--tools') + 1]).toBe('')
  const env = explainEnv(parentEnv())
  expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION'])
    expect(env[name]).toBeUndefined()
})
const parentEnv = () => ({
  PATH: process.env.PATH ?? '',
  HOME: dir,
  FAKE_DIR: dir,
  ANTHROPIC_AUTH_TOKEN: 'test-only',
  ANTHROPIC_API_KEY: 'sk' + '-test-not-for-the-meter',
  CLAUDECODE: '1',
  CLAUDE_CODE_CHILD_SESSION: 'abc',
})
const make = (over: Partial<Parameters<typeof createUsageRunner>[0]> = {}) =>
  createUsageRunner({ claude: FAKE, env: parentEnv(), ...over })
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** The fake has written the pids in `files` (the shell makes a file before it writes the number: waitForPid skips an empty one). */
const started = async (what: string, ...files: string[]) => {
  for (const f of files) await waitForPid(join(dir, f), t(10_000), what)
}
const dead = async (...files: string[]) => {
  await started('the fake to write its pids', ...files)
  const pids = files.map((f) => readPid(join(dir, f)))
  await waitFor(() => pids.every((p) => !alive(p)), 5000, 'the fake and its child to be killed')
}

describe('the limits and the process group', () => {
  test(
    'a claude that never answers is cut at the limit and its whole group dies',
    async () => {
      dir = testTempDir('spend-runner-')
      writeFileSync(join(dir, 'mode'), 'sleep')
      const r = await make({ timeoutMs: 400 }).run()
      expect(r).toEqual({ ok: false, reason: 'timeout' })
      await dead('pid', 'child')
    },
    t(20_000),
  )
})
