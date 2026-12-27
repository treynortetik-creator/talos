import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeProgram, t } from '@talos-app/testkit'
import { readinessChecks } from '../src/doctor-readiness.ts'
import { accountReport, type ProbeQuery, probeAccount } from '../src/readiness-account.ts'
import { expiryText } from '../src/sdk-thread/auth-expiry.ts'
import { accountSentence } from '../src/sdk-thread/checks.ts'
import { MAIN_CONNECTION_WARNING } from '../src/supervisor/main-mcp-scope.ts'
import { readyClaude } from './ready-claude.ts'

describe('local Claude initialization', () => {
  test.each([
    ['Claude Max 5x Subscription', 'Claude Max Subscription'],
    ['Claude Max 20x Subscription', 'Claude Ultra Subscription'],
    ['Claude Pro Subscription', 'Claude Pro Subscription'],
    ['team', 'Claude Team Subscription'],
    ['research_plan', 'Claude Research Plan Subscription'],
  ])('labels %s', (subscriptionType, label) => {
    const { problem: _problem, ...report } = accountReport({
      apiProvider: 'firstParty',
      subscriptionType,
      tokenSource: 'claude.ai',
    })
    expect(report).toEqual({
      signedIn: true,
      planLabel: label,
      tokenSource: 'claude.ai',
      apiProvider: 'firstParty',
      apiKeySource: null,
    })
  })

  test('reports the owner sentence in account.problem: set for an API key, null for Max', () => {
    const key = accountReport({
      apiProvider: 'firstParty',
      subscriptionType: 'Claude Max',
      tokenSource: 'claude.ai',
      apiKeySource: 'ANTHROPIC_API_KEY',
    })
    expect(key.problem).toContain("using an API key saved in Claude's own settings")
    expect(key.planLabel).toBeNull()
    const max = accountReport({ apiProvider: 'firstParty', subscriptionType: 'Claude Max', tokenSource: 'claude.ai' })
    expect(max.problem).toBeNull()
    expect(max.planLabel).toBe('Claude Max Subscription')
  })

  test('ready --json says "not signed in" for a never-signed-in Claude (#870)', () => {
    const never = accountReport({ apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: 'none' } as never)
    expect(never.signedIn).toBe(false)
    expect(never.problem).toContain('not signed in yet')
    expect(never.problem).not.toContain('ANTHROPIC_AUTH_TOKEN')
  })

  test('distinguishes signed out, unknown and non-subscription authentication', () => {
    expect(accountReport(undefined).signedIn).toBeNull()
    expect(accountReport({ tokenSource: 'none', apiKeySource: 'none' }).signedIn).toBe(false)
    expect(accountReport({ tokenSource: 'none', apiKeySource: 'apiKeyHelper' })).toMatchObject({
      signedIn: true,
      planLabel: null,
    })
    expect(accountReport({ apiProvider: 'bedrock' })).toMatchObject({ signedIn: true, planLabel: null })
    expect(accountReport({ tokenSource: 'none', email: 'alex@example.com' }).signedIn).toBe(true)
  })

  test.each([true, false])(
    'closes the query and sends zero messages (initialization succeeds: %s)',
    async (success) => {
      let closed = false
      let first: Promise<IteratorResult<unknown>> | undefined
      const query: ProbeQuery = ({ options, prompt }) => {
        expect(options.pathToClaudeCodeExecutable).toBe('/installed/claude')
        expect(options.settings).toMatchObject({ disableAllHooks: true })
        expect(options.persistSession).toBe(false)
        // a key in the owner's shell is no stop: the agent never gets it
        expect(options.env).not.toHaveProperty('ANTHROPIC_API_KEY')
        first = prompt[Symbol.asyncIterator]().next()
        return {
          initializationResult: async () => {
            if (!success) throw new Error('unavailable')
            return { account: { tokenSource: 'none' } }
          },
          close: () => {
            closed = true
          },
        }
      }
      const report = await probeAccount('/installed/claude', { ANTHROPIC_API_KEY: 'made-up' }, query)
      expect(report.signedIn).toBe(success ? false : null)
      expect(closed).toBe(true)
      expect((await first)?.done).toBe(true)
    },
  )
})

test.each([
  [{ tokenSource: 'none' }, 'signed out', 'claude auth login'],
  [{ apiProvider: 'bedrock' }, 'using another provider', 'Remove the provider setting'],
  [{ apiProvider: 'firstParty', apiKeySource: 'user' }, 'using an API key', 'Ask whoever set it up to take it out'],
] as const)('doctor explains when subscription sign-in is needed (%j)', async (input, reason, fix) => {
  const ready = await readyClaude()
  const rows = readinessChecks({
    ...ready,
    claude: { ...ready.claude, version: '2.1.99', tooOld: true },
    account: accountReport(input),
  })
  expect(rows).toContainEqual({ name: 'Claude Code', level: 'FAIL', detail: '2.1.99 (needs 2.1.304 or newer)' })
  const row = rows.find((check) => check.name === 'Claude account')
  expect(row?.level).toBe('FAIL')
  expect(row?.detail).toContain(reason)
  expect(row?.detail).toContain(fix)
})

test('a sign-in sentence names a command only where the menu would do nothing', () => {
  const codes = [
    'no account report',
    'not a first-party login',
    'an API key is in use',
    'not signed in',
    'not the claude.ai login',
  ] as const
  const lines = (['card', 'card_once_heard', 'computer'] as const).map(expiryText)
  for (const text of [...codes.map(accountSentence), ...lines]) expect(text).not.toMatch(/`|claude auth|terminal/i)
  expect(accountSentence('not signed in')).toContain('Sign in to Claude…')
  expect(accountSentence('not a paid plan')).not.toContain('Sign in to Claude…')
  expect(accountSentence('not a paid plan')).toContain(
    'or sign in with an account that has it: run `claude auth login`',
  )
  expect(expiryText('computer_no_menu')).toContain('run `claude auth login`')
})

test('doctor accepts the subscription token verified by the readiness probe', async () => {
  const ready = await readyClaude()
  const account = accountReport(
    { apiProvider: 'firstParty', subscriptionType: 'Claude Pro', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' },
    { fileToken: true },
  )
  const rows = readinessChecks({ ...ready, account })
  expect(rows.find((row) => row.name === 'Claude account')?.level).toBe('ok')
})

test(
  'ready and doctor read Main’s configuration and initialize the installed Claude without a model turn',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ready-'))
    const invoke = async (command = 'ready') => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), command, '--json'], {
        cwd: dir,
        env: { HOME: dir, TALOS_APP_HOME: dir, PATH: dir },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(code, stderr).toBe(0)
      return JSON.parse(stdout)
    }
    try {
      expect(await invoke()).toMatchObject({
        claude: { found: false, version: null, tooOld: null },
        tmux: { found: false, optional: true },
        account: { signedIn: null },
      })
      const missing = (await invoke('doctor')).checks
      expect(missing).toContainEqual(expect.objectContaining({ name: 'Claude Code', level: 'FAIL' }))
      expect(missing).toContainEqual(expect.objectContaining({ name: 'Main runtime', level: 'warn' }))
      const bin = join(dir, '.local', 'bin')
      mkdirSync(bin, { recursive: true })
      const native = join(bin, 'claude')
      fakeProgram(
        native,
        `#!/bin/sh
case "$1" in
  --version) echo '2.1.304 (Claude Code)' ;;
  plugin) echo '[{"id":"native-fixture","version":"1.0.0"}]' ;;
  *) exit 1 ;;
esac
`,
      )
      const nativeRows = (await invoke('doctor')).checks
      expect(nativeRows).toContainEqual(expect.objectContaining({ name: 'Claude Code', level: 'ok' }))
      expect(nativeRows).toContainEqual(expect.objectContaining({ name: 'mod native-fixture', level: 'ok' }))
      const executable = join(dir, 'my claude')
      writeFileSync(
        join(dir, 'supervisor.json'),
        JSON.stringify({ agent_dir: dir, main: { runtime: 'sdk' }, claude_path: executable }),
      )
      for (const [version, tooOld] of [
        ['2.1.99', true],
        ['3.0.0', false],
        ['unknown', null],
      ] as const) {
        fakeProgram(executable, `#!/bin/sh\n[ "$1" = --version ] || exit 1\necho "${version} (Claude Code)"\n`)
        expect(await invoke()).toMatchObject({
          claude: { found: true, version: version === 'unknown' ? null : version, minVersion: '2.1.304', tooOld },
          mainRuntime: 'sdk',
          account: { signedIn: null },
        })
      }
      // The installed SDK exchanges real stream-json control messages with this local CLI stand-in.
      fakeProgram(
        executable,
        `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv[2] === 'plugin') { console.log('[]'); process.exit(0) }
if (process.argv.includes('--version')) { console.log('2.1.304 (Claude Code)'); process.exit(0) }
for await (const line of createInterface({input: process.stdin})) {
  const frame = JSON.parse(line)
  appendFileSync('requests', JSON.stringify([frame.type, frame.request?.subtype]) + '\\n')
  if (frame.request?.subtype === 'initialize') {
    const account = {apiProvider:'firstParty', subscriptionType:'Claude Pro Subscription', tokenSource:'claude.ai'}
    console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{account}}}))
  }
  // limits kept from before, as Claude answers when its server does not
  const response = {rate_limits_available:true, rate_limits:{five_hour:null}}
  if (frame.request?.subtype === 'get_usage') console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response}}))
}
`,
      )
      expect(await invoke()).toMatchObject({
        account: {
          signedIn: true,
          planLabel: 'Claude Pro Subscription',
          tokenSource: 'claude.ai',
          apiProvider: 'firstParty',
          problem: null,
          checked: false,
        },
      })
      writeFileSync(
        join(dir, 'supervisor-status.json'),
        JSON.stringify({ phase: 'running', note: MAIN_CONNECTION_WARNING }),
      )
      const rows = (await invoke('doctor')).checks
      expect(rows).toContainEqual({
        name: 'Main’s connections',
        level: 'warn',
        detail: expect.stringContaining('your Claude connectors and the servers you added'),
      })
      for (const [name, level, detail] of [
        ['Claude Code', 'ok', '2.1.304'],
        ['Claude account', 'ok', 'Claude Pro Subscription'],
        ['claude mods', 'ok', 'none installed'],
        ['Claude Agent SDK version', 'ok', /^\d+\.\d+\.\d+/],
        ['Main runtime', 'ok', 'sdk'],
        ['tmux (optional)', 'warn', 'not found'],
      ] as const) {
        expect(rows).toContainEqual({ name, level, detail: expect.stringMatching(detail) })
      }
      expect(readFileSync(join(dir, 'requests'), 'utf8').trim().split('\n')).toEqual([
        '["control_request","initialize"]',
        '["control_request","get_usage"]',
        '["control_request","initialize"]',
      ])
      // the same stand-in, now reporting an API key: ready --json says why Talos won't start
      fakeProgram(
        executable,
        readFileSync(`${executable}-text`, 'utf8')
          .replace("tokenSource:'claude.ai'}", "tokenSource:'claude.ai', apiKeySource:'ANTHROPIC_API_KEY'}")
          .replace('five_hour:null', 'model_scoped:[]'),
      )
      const keyed = await invoke()
      expect(keyed.account.checked).toBe(true)
      expect(keyed.account.planLabel).toBeNull()
      expect(keyed.account.problem).toContain("using an API key saved in Claude's own settings")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  t(20_000),
)
