import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readCatalog } from '../../src/apps/catalog.ts'
import type { AppsCliDeps } from '../../src/apps/cli.ts'
import { appPaths } from '../../src/apps/paths.ts'
import { type CliIO, runCli } from '../../src/cli-main.ts'
import type { AppsHarness } from './harness.ts'
import { approvedFixture, memSecrets, readProbe, ScriptedSource, tmp } from './helpers.ts'

const live: AppsHarness[] = []
afterEach(async () => {
  while (live.length) await live.pop()?.h.stop()
})

// ---- the CLI ---------------------------------------------------------------------------------------------------------

function cli(home: string, deps: AppsCliDeps = {}, answers: string[] = []) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const io: CliIO = {
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    prompt: async (q) => {
      asked.push(q)
      return answers.shift() ?? 'n'
    },
    sleep: async () => {},
    now: () => Date.parse('2026-10-30T12:00:00Z'),
  }
  const env = {
    TALOS_APP_HOME: home,
    // A closed port on this machine: `doctor` asks the relay's /healthz for real, and this one is refused at once, with no DNS.
    // relay.example.com took Titan's WSL resolver about 10 s to fail; Bun 1.3 kept the failed lookup, Bun 1.4 asks again, so
    // the four doctor runs of one test passed its 20 s only by luck of that cache.
    TALOS_APP_RELAY_URL: 'http://127.0.0.1:9',
    PATH: process.env.PATH,
    HOME: tmp('empty-home-'),
  }
  return { out, err, asked, run: (argv: string[]) => runCli(argv, io, env, { apps: deps }), env }
}

describe('talos-app apps', () => {
  it('revoke by server name or by key prefix; nothing matching is an error; rev goes up', async () => {
    const home = tmp()
    const fx = await approvedFixture(home)
    const c = cli(home)
    expect(await c.run(['apps', 'revoke', 'nope'])).toBe(1)
    expect(c.err[0]).toContain('nothing approved matches nope')
    expect(await c.run(['apps', 'revoke', 'abc'])).toBe(1) // too short to be a key prefix
    expect(await c.run(['apps', 'revoke', fx.key.slice(0, 8)])).toBe(0)
    const cat = readCatalog(appPaths(home))
    expect(cat.ok && cat.catalog?.servers[0]?.resources[0]?.state).toBe('declined')
    expect(cat.ok && cat.catalog?.rev).toBe(2)
    expect(await c.run(['apps', 'revoke', 'probe'])).toBe(1) // already declined: nothing approved matches
    expect(await c.run(['apps', 'revoke'])).toBe(2)
  })
  it('scan prints control characters in server tool names as text before approval', async () => {
    const home = tmp()
    const agentDir = tmp('agent-')
    const uri = 'ui://probe/view.html'
    const probe = await readProbe()
    const source = new ScriptedSource(
      '2.1.312',
      [
        {
          name: 'probe',
          status: 'connected',
          tools: [{ name: 'board\u001b[2J', _meta: { ui: { resourceUri: uri } } }],
        },
      ],
      { [`probe:${uri}`]: probe.contents },
    )
    const scan = cli(home, { source, secrets: memSecrets().secrets }, ['y', 'Notes', 'ask'])
    expect(await scan.run(['apps', 'scan', '--agent-dir', agentDir])).toBe(0)
    expect(scan.out.join('\n')).toContain('board\\x1b[2J')
    expect(scan.asked.join('\n')).toContain('board\\x1b[2J')
    expect([...scan.out, ...scan.asked].join('\n')).not.toContain('\u001b')
  })
})

describe('the agent folder is never the home folder', () => {
  it('scan and install-app-hooks refuse it, and the user-scope folder stays untouched', async () => {
    const home = tmp()
    await approvedFixture(home)
    const c = cli(home)
    const userHome = c.env.HOME as string
    expect(await c.run(['apps', 'scan', '--agent-dir', userHome])).toBe(1)
    expect(c.err.at(-1)).toContain('agent folder is your home folder')
    expect(await c.run(['install-app-hooks', '--agent-dir', userHome])).toBe(1)
    expect(existsSync(join(userHome, '.claude'))).toBe(false)
  })
})
