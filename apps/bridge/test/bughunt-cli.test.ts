// Bug hunt 2026-11-10 (docs/audits/2026-11-10-bughunt-cli-docs.md), package P-C3: each test states the behaviour the CLI should
// have. The finding id is the report's CLI one (C2-C4, C6, C7, C9 are routed to other packages). Nothing here reaches a real relay: the relay URL is a
// closed local port, so a call that should never have been made fails fast.
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { tempHome } from './helpers.ts'

const DEAD_RELAY = 'http://127.0.0.1:9'

function cliIO() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    all: () => [...out, ...err].join('\n'),
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}

async function freshHome(): Promise<string> {
  const home = join(tempHome(), 'app')
  expect(await runCli(['init', '--relay-url', DEAD_RELAY], cliIO().io, { TALOS_APP_HOME: home })).toBe(0)
  return home
}

describe('bug hunt: talos-app CLI', () => {
  test('C1: `rotate --help` does not start a key rotation', async () => {
    const home = await freshHome()
    const c = cliIO()
    await runCli(['rotate', '--help'], c.io, { TALOS_APP_HOME: home })
    // today: a new key pair is written to bridge.key.next and the relay is called
    expect(existsSync(`${paths(home).bridgeKey}.next`)).toBe(false)
    expect(c.all()).not.toContain('rotation failed')
  })
})
