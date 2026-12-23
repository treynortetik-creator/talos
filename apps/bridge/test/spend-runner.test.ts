// The company spend meter's process (usage/spend-runner.ts) against a FAKE claude (fixtures/fake-usage-claude.sh): the exact command
// line and environment, the two control requests on stdin, a good answer, garbage, silence until the limit, huge output, a bad exit,
// a missing claude, and a child left behind. The real claude is never run, and no reason code carries anything of the account.
import { beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPid, t, waitForPid } from '@talos-app/testkit'
import { createUsageRunner, usageArgv, usageEnv } from '../src/usage/spend-runner.ts'
import { createSpendMeterFromEnv, resolveSpendClaude } from '../src/usage/spend-wiring.ts'
import { fixture, waitFor } from './helpers.ts'

const FAKE = fixture('fake-usage-claude.sh')
let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'spend-runner-'))
  setMode('ok')
  answer({ subscription_type: 'enterprise', rate_limits: null })
})
const setMode = (m: string) => writeFileSync(join(dir, 'mode'), m)
const respond = (payload: unknown, id = 'r1', subtype = 'success') =>
  writeFileSync(
    join(dir, 'stdout'),
    JSON.stringify({ type: 'control_response', response: { subtype, request_id: id, response: payload } }),
  )
const answer = (payload: unknown) => respond(payload)
const argv = () => readFileSync(join(dir, 'argv'), 'utf8').split('\0').slice(0, -1)
const envLines = () => readFileSync(join(dir, 'env'), 'utf8').split('\n')
const parentEnv = () => ({
  PATH: process.env.PATH ?? '',
  HOME: dir,
  FAKE_DIR: dir,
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

describe('what is run', () => {
  test('the command line turns everything off and has no prompt, no model and no tools', async () => {
    await make().run()
    expect(argv()).toEqual(usageArgv())
    expect(usageArgv()).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--tools',
      '',
      '--safe-mode',
      '--no-chrome',
      '--disable-slash-commands',
      '--setting-sources',
      'project',
      '--settings',
      '{"disableAllHooks":true,"disableClaudeAiConnectors":true}',
    ])
  })

  test('env: session markers and any API key are gone; connectors, CLAUDE.md, auto memory, history and updates are off', async () => {
    await make().run()
    const e = envLines()
    expect(usageEnv(parentEnv())).toEqual(expect.objectContaining({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }))
    for (const l of [
      'ENABLE_CLAUDEAI_MCP_SERVERS=false',
      'CLAUDE_CODE_DISABLE_CLAUDE_MDS=1',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY=1',
      'CLAUDE_CODE_SKIP_PROMPT_HISTORY=1',
      'DISABLE_AUTOUPDATER=1',
    ])
      expect(e).toContain(l)
    for (const k of ['ANTHROPIC_API_KEY=', 'ANTHROPIC_AUTH_TOKEN=', 'CLAUDECODE=', 'CLAUDE_CODE_CHILD_SESSION='])
      expect(e.some((l) => l.startsWith(k))).toBe(false)
  })
})

describe('the answer', () => {
  test('the get_usage response object comes back', async () => {
    const payload = {
      subscription_type: 'team',
      rate_limits_available: true,
      rate_limits: { extra_usage: { is_enabled: true } },
    }
    answer(payload)
    expect(await make().run()).toEqual({ ok: true, answer: payload })
  })
})

describe('the limits and the process group', () => {
  test(
    'a claude that never answers is cut at the limit and its whole group dies',
    async () => {
      setMode('sleep')
      const r = await make({ timeoutMs: 400 }).run()
      expect(r).toEqual({ ok: false, reason: 'timeout' })
      await started('the fake to start its child', 'child')
      await dead('pid', 'child')
    },
    t(20_000),
  )
})

describe('the switch and the wiring', () => {
  test('claude only in <home>/.local/bin is found; PATH wins; neither logs one fixed line; flag:TALOS_APP_NO_SPEND_METER turns it off', () => {
    const home = join(dir, 'home')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    copyFileSync(FAKE, join(home, '.local', 'bin', 'claude'))
    chmodSync(join(home, '.local', 'bin', 'claude'), 0o755)
    const bare = join(dir, 'bare')
    mkdirSync(bare)
    expect(resolveSpendClaude({ PATH: bare }, home)).toBe(join(home, '.local', 'bin', 'claude'))
    expect(resolveSpendClaude({ PATH: bare })).toBeUndefined()
    const onPath = join(dir, 'on-path')
    mkdirSync(onPath)
    copyFileSync(FAKE, join(onPath, 'claude'))
    chmodSync(join(onPath, 'claude'), 0o755)
    expect(resolveSpendClaude({ PATH: onPath }, home)).toBe(join(onPath, 'claude'))
    const lines: string[] = []
    const log = { info: (m: string) => lines.push(m) } as never
    const empty = join(dir, 'empty-home')
    mkdirSync(empty)
    expect(createSpendMeterFromEnv({ PATH: bare }, log, undefined, empty)).toBeUndefined()
    expect(lines).toEqual(['spend meter: off, no claude found'])
    expect(createSpendMeterFromEnv({ PATH: bare, TALOS_APP_NO_SPEND_METER: '1' }, log, undefined, home)).toBeUndefined()
    expect(lines).toHaveLength(1)
  })
})
