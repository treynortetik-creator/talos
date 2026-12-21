// gate-reads: apps/bridge/src/*
import { describe, expect, it } from 'bun:test'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildScanOptions, neverYielding, resolveClaude, sdkStatusSource } from '../../src/apps/sdk-source.ts'
import { tmp } from './helpers.ts'

const input = (over: Record<string, unknown> = {}) => ({
  agentDir: '/agent',
  claudePath: '/usr/local/bin/claude',
  env: { PATH: '/usr/bin', TALOS_APP_BRIDGE: '1', KEEP: 'yes' } as Record<string, string | undefined>,
  excludePlugins: [] as string[],
  ...over,
})

// The release's source tarball leaves out the Agent SDK's bundled Claude binary (one per CPU, about 250 MB each), so one tarball
// serves both Mac CPUs. That holds only while every SDK session is handed the installed claude: the SDK looks for its own binary
// only when no path is given. So the SDK is named in exactly these files, and each is held to that rule below:
//  - apps/sdk-source.ts: the apps scan's runtime import (its options carry `pathToClaudeCodeExecutable`, tested in the next block);
//  - readiness-account.ts: the account check passes the installed executable (readiness.test.ts checks its query options).
//  - sdk-thread/wiring.ts: the SDK thread runner's runtime import (a second use, on purpose: an SDK thread's session). Its query only ever
//    gets options from sdk-thread/options.ts, which sets `pathToClaudeCodeExecutable` from the plan's program, and the runner adds a spawn
//    hook that runs that same file (sdk-thread/launch-parity.test.ts asserts the command the real SDK hands its spawn hook);
//  - sdk-thread/checks.ts: not an import: it resolves the package's own package.json to read the claude version it was built with.
//  - sdk-thread/resume-at.ts: reads saved messages with getSessionMessages and copies a saved transcript up to one message with
//    forkSession (a rewind), both through a store of our own and without launching a session.
// Types alone (`import type`) are fine anywhere.
//  - supervisor/sdk-wiring.ts and supervisor/main-sdk.ts (#218): the supervisor's own thread runner and Main on the SDK. Both take
//    their options from buildSdkThreadOptions (the installed claude) and spawn through spawnDetached, as wiring.ts does.
const SDK_USERS = [
  'apps/sdk-source.ts',
  'readiness-account.ts',
  'sdk-thread/checks.ts',
  'sdk-thread/resume-at.ts',
  'sdk-thread/wiring.ts',
  'supervisor/main-sdk.ts',
  'supervisor/sdk-wiring.ts',
]

describe('the Agent SDK is used in one place only, always with the installed claude', () => {
  const src = join(import.meta.dir, '..', '..', 'src')
  // any mention in a string: a static or dynamic import, a require, a re-export, a subpath, either quote
  const named = /['"`]@anthropic-ai\/claude-agent-sdk(\/[^'"`]*)?['"`]/
  const mentions = (file: string) =>
    readFileSync(join(src, file), 'utf8')
      .split('\n')
      .filter((l) => named.test(l) && !/^import type /.test(l.trim()))

  it('no other file in apps/bridge/src imports @anthropic-ai/claude-agent-sdk (types alone are fine)', () => {
    const users: string[] = []
    for (const f of new Bun.Glob('**/*.{ts,tsx,js,mjs,cjs,mts}').scanSync(src))
      if (mentions(f).length > 0) users.push(f)
    expect([...new Set(users)].sort()).toEqual(SDK_USERS)
  })

  it('checks.ts only resolves the package to read its version: it never loads the SDK’s code', () => {
    for (const l of mentions('sdk-thread/checks.ts')) expect(l).toMatch(/resolve\(|pkg\.name ===/)
  })

  it('every runtime use of the SDK goes through options that name the installed claude, never the bundled one', () => {
    // The resume boundary reads and forks saved history (a rewind) and imports no session launcher: no `query`.
    expect(mentions('sdk-thread/resume-at.ts')).toEqual([
      "import { forkSession, getSessionMessages, type Options, type SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'",
    ])
    // the scan: its options are built in sdk-source.ts and carry the path (tested below)
    const scan = readFileSync(join(src, 'apps/sdk-source.ts'), 'utf8')
    expect(scan).toMatch(/pathToClaudeCodeExecutable:\s*i\.claudePath/)
    // the runner: the only caller of its query is the runner's launch try (launch-try.ts), which builds the options with
    // buildSdkThreadOptions and refuses a plan with no program; those options always set the path, and it always adds the spawn hook
    const options = readFileSync(join(src, 'sdk-thread/options.ts'), 'utf8')
    expect(options).toMatch(/pathToClaudeCodeExecutable:\s*realFile\(program\)/)
    expect(options).toMatch(/the plan has no program/)
    const runner = readFileSync(join(src, 'sdk-thread/runner.ts'), 'utf8')
    const launchTry = readFileSync(join(src, 'sdk-thread/launch-try.ts'), 'utf8')
    const launch = readFileSync(join(src, 'sdk-thread/session-launch.ts'), 'utf8')
    expect(launchTry).toMatch(/options = checkedSessionOptions\(plan,/)
    expect(launch).toMatch(/buildSdkThreadOptions\(plan,/)
    expect(launchTry).toMatch(/spawnClaudeCodeProcess:/)
    expect((launchTry.match(/\.queryFn\(/g) ?? []).length).toBe(1) // one call, with those options
    expect(runner).not.toMatch(/\.queryFn\(/) // the runner itself never calls the query
    // and nothing else in the bridge calls the runner's port with its own options: the query function is wired in one place
    const wiring = readFileSync(join(src, 'sdk-thread/wiring.ts'), 'utf8')
    expect((wiring.match(/sdkQuery/g) ?? []).length).toBe(2) // the import and the default queryFn
  })
})

describe('the options the scan hands the SDK (M5.1 step 2)', () => {
  it('hooks off, the installed binary, legacy negotiation, no TALOS_APP_BRIDGE, plugin servers allowed', () => {
    const o = buildScanOptions(input()) as Record<string, unknown>
    expect(o.cwd).toBe('/agent')
    expect(o.pathToClaudeCodeExecutable).toBe('/usr/local/bin/claude')
    expect((o.settings as { disableAllHooks: boolean }).disableAllHooks).toBe(true)
    expect(o.strictMcpConfig).toBe(false)
    const env = o.env as Record<string, string | undefined>
    expect(env.MCP_PROTOCOL_NEGOTIATION).toBe('legacy')
    expect('TALOS_APP_BRIDGE' in env).toBe(false)
    expect(env.KEEP).toBe('yes')
  })
  it('--exclude-plugin turns that plugin off in the inline settings', () => {
    const o = buildScanOptions(input({ excludePlugins: ['chan@mkt', 'other@mkt'] })) as {
      settings: { enabledPlugins: Record<string, boolean> }
    }
    expect(o.settings.enabledPlugins).toEqual({ 'chan@mkt': false, 'other@mkt': false })
  })
  it("does not mutate the caller's environment", () => {
    const i = input()
    buildScanOptions(i)
    expect(i.env.TALOS_APP_BRIDGE).toBe('1')
    expect(i.env.MCP_PROTOCOL_NEGOTIATION).toBeUndefined()
  })
  it('claude is found on PATH, in order, and only if executable; none found is undefined', () => {
    const d1 = tmp()
    const d2 = tmp()
    writeFileSync(join(d2, 'claude'), '#!/bin/sh\n')
    chmodSync(join(d2, 'claude'), 0o755)
    writeFileSync(join(d1, 'claude'), 'not executable')
    chmodSync(join(d1, 'claude'), 0o644)
    expect(resolveClaude(`${d1}:${d2}`)).toBe(join(d2, 'claude'))
    expect(resolveClaude(d1)).toBeUndefined()
    expect(resolveClaude(undefined)).toBeUndefined()
    expect(resolveClaude('')).toBeUndefined()
  })
})

describe('no model turn, ever', () => {
  it('the prompt stream never yields and ends when told', async () => {
    const p = neverYielding()
    const it = p.iterable[Symbol.asyncIterator]()
    const raced = await Promise.race([
      it.next().then(() => 'yielded'),
      new Promise((r) => setTimeout(() => r('quiet'), 40)),
    ])
    expect(raced).toBe('quiet')
    expect(p.yielded()).toBe(0)
    p.end()
    expect((await it.next()).done).toBe(true)
  })
  it('only control requests are used: the fake query records exactly which methods ran, and no message is ever pulled', async () => {
    const calls: string[] = []
    let params: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> } | undefined
    const q = {
      initializationResult: async () => {
        calls.push('initializationResult')
        return { claude_code_version: '2.1.312' }
      },
      mcpServerStatus: async () => {
        calls.push('mcpServerStatus')
        return [
          {
            name: 'probe',
            status: 'connected',
            source: 'local',
            config: { type: 'stdio', command: 'x', args: [] },
            tools: [{ name: 't', annotations: { readOnly: true }, _meta: { ui: { resourceUri: 'ui://a/b' } } }],
          },
        ]
      },
      reconnectMcpServer: async (n: string) => {
        calls.push(`reconnect:${n}`)
      },
      readMcpResource: async (s: string, u: string) => {
        calls.push(`read:${s}:${u}`)
        return { contents: [{ uri: u, text: 'x' }] }
      },
      close: () => {
        calls.push('close')
      },
      // anything that would run a turn
      next: () => {
        calls.push('NEXT')
        throw new Error('a message was requested')
      },
      interrupt: () => calls.push('INTERRUPT'),
      setModel: () => calls.push('SETMODEL'),
    }
    const src = sdkStatusSource(input(), ((p: typeof params) => {
      params = p
      return q
    }) as never)
    expect(await src.start()).toEqual({ claudeCodeVersion: '2.1.312' })
    const st = await src.status()
    expect(st[0]).toMatchObject({ name: 'probe', status: 'connected', source: 'local' })
    await src.reconnect('probe')
    expect((await src.readResource('probe', 'ui://a/b')).contents.length).toBe(1)
    // the prompt handed to the SDK never produced a message
    const it = (params as NonNullable<typeof params>).prompt[Symbol.asyncIterator]()
    expect(
      await Promise.race([it.next().then(() => 'yielded'), new Promise((r) => setTimeout(() => r('quiet'), 30))]),
    ).toBe('quiet')
    src.close()
    expect((await it.next()).done).toBe(true)
    expect(calls).toEqual([
      'initializationResult',
      'mcpServerStatus',
      'reconnect:probe',
      'read:probe:ui://a/b',
      'close',
    ])
    expect(
      ((params as NonNullable<typeof params>).options.settings as { disableAllHooks: boolean }).disableAllHooks,
    ).toBe(true)
  })
  it('using the source before start() is an error, not a crash', async () => {
    const src = sdkStatusSource(input(), (() => ({})) as never)
    await expect(src.status()).rejects.toThrow('not started')
    src.close()
  })
})
