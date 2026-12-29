import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { type CliDeps, runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { mcpEntry } from '../src/mcp-config.ts'
import { type Harness, startHarness, tempHome, waitFor, writeKit } from './helpers.ts'
import { quietInline } from './quiet-inline.ts'

setDefaultTimeout(t(10_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

function cliIO(clock?: { t: number }) {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      // a clock that runs fast, so enroll's 10 minute wait ends at once
      now: () => {
        if (!clock) return Date.now()
        clock.t += 60_000
        return clock.t
      },
    },
  }
}
const envOf = (home: string, relayUrl?: string) => ({
  TALOS_APP_HOME: home,
  ...(relayUrl ? { TALOS_APP_RELAY_URL: relayUrl } : {}),
})

/** A home whose bridge.key the FakeRelay has never heard of: what a rotated or never-pasted key looks like. */
async function homeWithUnknownKey(relayUrl: string) {
  const home = join(tempHome(), 'app')
  const c = cliIO()
  expect(await runCli(['init', '--relay-url', relayUrl], c.io, { TALOS_APP_HOME: home })).toBe(0)
  return { home, pub: (JSON.parse(readFileSync(paths(home).bridgeKey, 'utf8')) as { public: string }).public }
}

const aliveAll: CliDeps = { alive: () => true }

test('a relay that refuses the key: the bare 401 becomes the fix, and no spent code is left behind', async () => {
  h = await startHarness({ startBridge: false })
  const bad = await homeWithUnknownKey(h.relay.httpUrl)
  const c = cliIO({ t: Date.now() })
  expect(await runCli(['enroll'], c.io, envOf(bad.home, h.relay.httpUrl))).toBe(1)
  const err = c.err.join('\n')
  expect(err).toContain("turned away this Mac's key")
  expect(err).not.toContain('BRIDGE_PUBKEY')
  expect(err).not.toContain('relay said 401')
  expect(readdirSync(paths(bad.home).enrollPending)).toEqual([])
})

describe('D54 talos-app start', () => {
  const agent = () => {
    const dir = tempHome('talos-agent-')
    writeFileSync(
      join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: { 'talos-app': { command: 'bun', args: ['run', '--cwd', '/x', '--silent', 'start'], env: {} } },
      }),
    )
    return writeKit(dir) // start refuses a folder without the kit (kit-guard.test.ts)
  }

  test('once install-guards has run, start carries the guards settings; a --settings of the owner is kept and warned about', async () => {
    const dir = agent()
    const home = tempHome()
    const settings = join(home, 'guards', 'settings.json')
    mkdirSync(join(home, 'guards'), { recursive: true })
    writeFileSync(settings, '{}')
    const run = async (flags: string[]) => {
      const calls: string[][] = []
      const c = cliIO()
      await runCli(['start', '--agent-dir', dir, '--', ...flags], c.io, envOf(home), {
        which: () => '/opt/bin/claude',
        spawn: async (cmd) => {
          calls.push(cmd)
          return 0
        },
      })
      return { cmd: calls[0] as string[], err: c.err.join('\n') }
    }
    const launch = join(home, 'guards', 'main-launch.json')
    const plain = await run(['--model', 'opus'])
    expect(plain.cmd.slice(1, 3)).toEqual(['--settings', launch])
    expect(JSON.parse(readFileSync(launch, 'utf8')).deniedMcpServers).toEqual([{ serverName: 'computer-use' }])
    expect(plain.err).toBe('')
    const own = await run(['--settings', 'mine.json'])
    // theirs untouched (Claude runs in the agent folder, so a relative path means that folder), the deny right before it
    expect(own.cmd.slice(1, 5)).toEqual(['--disallowedTools', 'mcp__computer-use', '--settings', 'mine.json'])
    expect(own.err).toContain('NOT active')
    expect(own.err).not.toContain("Claude Code's own computer use is NOT turned off")
    rmSync(settings)
    const none = (await run([])).cmd
    expect(none.slice(1, 3)).toEqual(['--settings', quietInline()])
  })

  test('with the extra lock on, a link made after the first check and before the spawn refuses the start; nothing is spawned', async () => {
    const dir = agent()
    const home = tempHome()
    // the entry as Talos writes it now (the one project MCP server the lock allows, by what Talos recorded about its bridge)
    writeFileSync(
      join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'talos-app': mcpEntry(join(import.meta.dir, '..'), home, dir) } }),
    )
    writeFileSync(join(home, 'config.json'), JSON.stringify({ os_sandbox: true }))
    writeFileSync(join(home, 'devices.json'), '{}')
    // a locked Main starts only with the guards installed
    mkdirSync(join(home, 'guards'), { recursive: true })
    writeFileSync(join(home, 'guards', 'settings.json'), '{}')
    const run = async (between?: () => void) => {
      const c = cliIO()
      let spawned = false
      const code = await runCli(['start', '--agent-dir', dir], c.io, envOf(home), {
        which: () => '/opt/bin/claude',
        spawn: async () => {
          spawned = true
          return 0
        },
        ...(between ? { beforeSandboxRecheck: between } : {}),
      })
      return { code, spawned, err: c.err.join('\n') }
    }
    const clear = await run()
    expect(clear, clear.err).toMatchObject({ code: 0, spawned: true })
    const late = await run(() => linkSync(join(home, 'devices.json'), join(tempHome(), 'extra')))
    expect(late.spawned).toBe(false)
    expect(late.code).toBe(1)
    expect(late.err).toContain('has another name')
  })
})

test(
  'bundles doctor, status --json and the log, with no key, token, setup code or home folder in it',
  async () => {
    h = await startHarness()
    await waitFor(() => existsSync(paths(h?.home ?? '').status), 3000, 'status.json')
    const key = JSON.parse(readFileSync(paths(h.home).bridgeKey, 'utf8')) as { public: string; pkcs8: string }
    const code = 'Zq9XkLm3Vb7Rt2Yw8Hn4Jc6Pd5Fs1Ga0'
    writeFileSync(
      paths(h.home).log,
      [
        { level: 'warn', time: 1, msg: `open ${h.relay.httpUrl}/enroll#${code}` },
        {
          level: 'error',
          time: 2,
          msg: 'call failed',
          authorization: 'TalosBridge abc.def.ghi',
          token: 'tok_1234567890',
        },
        { level: 'info', time: 3, msg: 'plain line stays', pkcs8: key.pkcs8 },
        { level: 'info', time: 4, msg: `BRIDGE_PUBKEY=${key.public}` },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n'),
    )
    const c = cliIO()
    const outFile = join(tempHome(), 'report.txt')
    expect(
      await runCli(['report', '--agent-dir', h.home, '--out', outFile], c.io, envOf(h.home, h.relay.httpUrl), aliveAll),
    ).toBe(0)
    const text = readFileSync(outFile, 'utf8')
    expect((statSync(outFile).mode & 0o777).toString(8)).toBe('600')
    expect(text).toContain('plain line stays')
    for (const secret of [
      key.public,
      key.pkcs8,
      code,
      'abc.def.ghi',
      'tok_1234567890',
      process.env.HOME ?? '/nope/nope',
    ])
      expect(text).not.toContain(secret)
  },
  t(15_000),
)
