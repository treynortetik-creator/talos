import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { readinessChecks } from '../src/doctor-readiness.ts'
import { accountReport, type ProbeQuery, probeAccount } from '../src/readiness-account.ts'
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
    expect(key.problem).toContain("using an API key, so Talos won't start")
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
      const report = await probeAccount('/installed/claude', {}, query)
      expect(report.signedIn).toBe(success ? false : null)
      expect(closed).toBe(true)
      expect((await first)?.done).toBe(true)
    },
  )
})

test.each([
  [{ tokenSource: 'none' }, 'signed out'],
  [{ apiProvider: 'bedrock' }, 'using another provider'],
  [{ apiProvider: 'firstParty', apiKeySource: 'user' }, 'using an API key'],
] as const)('doctor explains when subscription sign-in is needed (%j)', async (input, reason) => {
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
  expect(row?.detail).toContain('claude auth login')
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
  'doctor with the test preload never invokes the owner’s Claude when HOME and PATH are omitted',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'doctor-$owner-'))
    const bin = join(home, '.local', 'bin')
    const childTmp = join(home, 'tmp')
    try {
      mkdirSync(bin, { recursive: true })
      mkdirSync(childTmp)
      const executable = join(bin, 'claude')
      const marker = `${executable}.calls`
      writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.calls"\nexit 1\n', { mode: 0o700 })
      // Prove the recorder observes a real invocation before using its silence as evidence.
      Bun.spawnSync([executable, '--version'])
      expect(readFileSync(marker, 'utf8')).toBe('--version\n')
      rmSync(marker)
      // Start with the scratch HOME so homedir() sees it even for callers that supply an empty environment.
      const child = Bun.spawn([process.execPath, 'test', './test/permission-restart-doctor.test.ts'], {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, HOME: home, TMPDIR: childTmp },
        stdout: 'ignore',
        stderr: 'pipe',
      })
      const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect(existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe('')
      expect(code, errors).toBe(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
  t(30_000),
)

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
      writeFileSync(
        native,
        `#!/bin/sh
case "$1" in
  --version) echo '2.1.304 (Claude Code)' ;;
  plugin) echo '[{"id":"native-fixture","version":"1.0.0"}]' ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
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
        ['2.1.304', false],
        ['3.0.0', false],
        ['unknown', null],
      ] as const) {
        writeFileSync(executable, `#!/bin/sh\n[ "$1" = --version ] || exit 1\necho "${version} (Claude Code)"\n`)
        chmodSync(executable, 0o700)
        expect(await invoke()).toMatchObject({
          claude: { found: true, version: version === 'unknown' ? null : version, minVersion: '2.1.304', tooOld },
          mainRuntime: 'sdk',
          account: { signedIn: null },
        })
      }
      // The installed SDK exchanges real stream-json control messages with this local CLI stand-in.
      writeFileSync(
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
        '["control_request","initialize"]',
      ])
      // the same stand-in, now reporting an API key: ready --json says why Talos won't start
      writeFileSync(
        executable,
        readFileSync(executable, 'utf8').replace(
          "tokenSource:'claude.ai'}",
          "tokenSource:'claude.ai', apiKeySource:'ANTHROPIC_API_KEY'}",
        ),
      )
      const keyed = await invoke()
      expect(keyed.account.planLabel).toBeNull()
      expect(keyed.account.problem).toContain("is using an API key, so Talos won't start")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  t(20_000),
)
