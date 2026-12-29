import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'

const home = mkdtempSync('/tmp/tg')
afterAll(() => rmSync(home, { recursive: true, force: true }))

const GATED: [string, string[]][] = [
  ['enroll', ['enroll', '--no-qr']],
  ['enroll --confirm', ['enroll', '--confirm']],
  ['rotate', ['rotate']],
  ['trust on', ['trust', 'on']],
  ['chats list', ['chats', 'list', '--json']],
  ['chats add', ['chats', 'add', '11111111-1111-4111-8111-111111111111']],
  // a Slack bot token is typed at a prompt in a terminal, never piped (#1812)
  ['slack bot-token', ['slack', 'bot-token', 'cn_0123456789abcdefghijAB']],
  ['slack bot-token --remove', ['slack', 'bot-token', 'cn_0123456789abcdefghijAB', '--remove']],
]

test('privileged commands require a terminal even when stdin supplies confirmation', async () => {
  const out: string[] = []
  const err: string[] = []
  const io = (isTerminal: boolean) => ({
    isTerminal,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => 'y',
    sleep: async () => {},
    now: () => Date.now(),
  })
  const env = { TALOS_APP_HOME: home }
  for (const [name, args] of GATED) {
    err.length = 0
    expect(await runCli(args, io(false), env), name).toBe(1)
    expect(err.join('\n'), name).toMatch(/only runs in (?:Terminal|a terminal)/)
  }
  expect(existsSync(join(home, 'enroll-pending'))).toBe(false)
  expect(await runCli(['devices'], io(true), env)).toBe(0)
})
