// The company spend meter's process (usage/spend-runner.ts) against a FAKE claude (fixtures/fake-usage-claude.sh): the exact command
// line and environment, the two control requests on stdin, a good answer, garbage, silence until the limit, huge output, a bad exit,
// a missing claude, and a child left behind. The real claude is never run, and no reason code carries anything of the account.
import { beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPid, t, waitForPid } from '@talos-app/testkit'
import {
  createUsageRunner,
  USAGE_OUTPUT_MAX,
  USAGE_TIMEOUT_MS,
  usageArgv,
  usageEnv,
} from '../src/usage/spend-runner.ts'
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
const calls = () =>
  existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n').length - 1 : 0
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
  test('limits: 20 s and 256 KiB', () => {
    expect(USAGE_TIMEOUT_MS).toBe(20_000)
    expect(USAGE_OUTPUT_MAX).toBe(256 * 1024)
  })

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

  test('stdin: an initialize and one get_usage control request, one line each, nothing else', async () => {
    await make().run()
    const lines = readFileSync(join(dir, 'stdin'), 'utf8').split('\n').filter(Boolean)
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { type: 'control_request', request_id: 'r0', request: { subtype: 'initialize' } },
      { type: 'control_request', request_id: 'r1', request: { subtype: 'get_usage', skip_behaviors: true } },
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

  test('cwd is a fresh empty temp folder, gone afterwards, and not the folder the bridge runs in', async () => {
    await make().run()
    const cwd = readFileSync(join(dir, 'cwd'), 'utf8').trim()
    expect(cwd).not.toBe(process.cwd())
    expect(cwd).toContain('talos-usage-')
    expect(existsSync(cwd)).toBe(false)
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

  test('garbage lines, other responses and other message types around it are skipped', async () => {
    writeFileSync(
      join(dir, 'stdout'),
      [
        'not json at all',
        '{"type":"system","subtype":"init"}',
        '{"type":"control_response","response":{"subtype":"success","request_id":"r9","response":{"x":1}}}',
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: 'r1', response: { ok: 1 } },
        }),
      ].join('\n'),
    )
    expect(await make().run()).toEqual({ ok: true, answer: { ok: 1 } })
  })

  test('an error response, a response that is not an object, and an answer for another request are no answer', async () => {
    respond({ message: 'no' }, 'r1', 'error')
    expect(await make().run()).toEqual({ ok: false, reason: 'refused' })
    respond('text')
    expect(await make().run()).toEqual({ ok: false, reason: 'refused' })
    respond({ a: 1 }, 'r7')
    expect(await make({ timeoutMs: 600 }).run()).toEqual({ ok: false, reason: 'timeout' })
  })

  test('a claude that exits 0 with no answer is "no answer"; a bad exit is "exit N"', async () => {
    setMode('silent')
    expect(await make().run()).toEqual({ ok: false, reason: 'no answer' })
    setMode('exit1')
    expect(await make().run()).toEqual({ ok: false, reason: 'exit 1' })
  })

  test('a missing claude is "could not run", never a path', async () => {
    const r = await make({ claude: join(dir, 'no', 'such', 'claude') }).run()
    expect(r).toEqual({ ok: false, reason: 'could not run' })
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

  test('more output than the cap is cut and the group dies', async () => {
    setMode('huge')
    const r = await make().run()
    expect(r).toEqual({ ok: false, reason: 'answer too long' })
    await dead('pid')
  })

  test(
    'a child the claude leaves behind after answering is killed too',
    async () => {
      setMode('child')
      answer({ subscription_type: 'team', rate_limits: null })
      const r = await make().run()
      expect(r.ok).toBe(true)
      await started('the fake to start its child', 'child')
      await dead('pid', 'child')
    },
    t(20_000),
  )

  test(
    'close() kills a run in progress and later runs fail at once without starting anything',
    async () => {
      setMode('sleep')
      const rn = make({ timeoutMs: 60_000 })
      const p = rn.run()
      await started('the fake to start its child', 'child')
      rn.close()
      expect(await p).toEqual({ ok: false, reason: 'closed' })
      await dead('pid', 'child')
      const before = calls()
      expect(await rn.run()).toEqual({ ok: false, reason: 'closed' })
      expect(calls()).toBe(before)
    },
    t(30_000),
  )

  test('every reason is a short fixed code: no path, no account', async () => {
    const reasons: string[] = []
    for (const m of ['exit1', 'silent']) {
      setMode(m)
      const r = await make().run()
      if (!r.ok) reasons.push(r.reason)
    }
    reasons.push((await make({ claude: '/nonexistent/claude' }).run()).ok ? '' : 'could not run')
    for (const r of reasons) expect(r).toMatch(/^[a-z0-9 ]{1,24}$/)
  })
})

describe('the switch and the wiring', () => {
  test('flag:TALOS_APP_NO_SPEND_METER=1 turns it off even when claude is there; unset or 0 leaves it on', () => {
    const bin = join(dir, 'flag-bin')
    mkdirSync(bin)
    copyFileSync(FAKE, join(bin, 'claude'))
    chmodSync(join(bin, 'claude'), 0o755)
    const PATH = bin
    expect(resolveSpendClaude({ PATH, TALOS_APP_NO_SPEND_METER: '1' })).toBeUndefined()
    expect(resolveSpendClaude({ PATH, TALOS_APP_NO_SPEND_METER: '0' })).toBeDefined()
    expect(resolveSpendClaude({ PATH })).toBeDefined()
  })

  test('with no claude on PATH there is no meter, and the test preload turns it off for every test', () => {
    expect(resolveSpendClaude({ PATH: join(dir, 'empty') })).toBeUndefined()
    expect(createSpendMeterFromEnv({ PATH: join(dir, 'empty') }, console as never)).toBeUndefined()
    expect(process.env.TALOS_APP_NO_SPEND_METER).toBe('1')
  })

  test('claude only in <home>/.local/bin is found; PATH wins; neither logs one fixed line; the flag stays silent', () => {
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

  test('with a claude on PATH the meter runs it, once after its first delay, and close() ends the run', async () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    copyFileSync(FAKE, join(bin, 'claude'))
    chmodSync(join(bin, 'claude'), 0o755)
    const logs: unknown[] = []
    const meter = createSpendMeterFromEnv({ ...parentEnv(), PATH: `${bin}:${process.env.PATH}` }, {
      info: (...a: unknown[]) => logs.push(a),
    } as never)
    expect(meter).toBeDefined()
    answer({
      subscription_type: 'team',
      rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 10_000, used_credits: 2_500 } },
    })
    meter?.tick(Date.now() + 10 * 60_000)
    await meter?.settled()
    expect(meter?.reading()).toMatchObject({ kind: 'spend_limit', percent: 25, used_usd: 25, limit_usd: 100 })
    expect(calls()).toBe(1)
    meter?.close()
  })
})
