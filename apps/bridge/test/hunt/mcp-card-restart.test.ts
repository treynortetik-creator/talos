import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { raiseMcpSignInCards } from '../../src/mcp-signin-cards.ts'
import { writeMcpNeeds, writeThreadNeeds } from '../../src/session/mcp-signin-needs.ts'

const E1 = '11111111-2222-3333-4444-555555555551'

test('a bridge restart while Main keeps running does not post the same sign-in card and thread note again', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hunt-cards-'))
  mkdirSync(join(home, 'run'), { recursive: true })
  const at = Date.now()
  writeFileSync(join(home, 'run/main-sdk-live'), JSON.stringify({ session: 'main-sdk', at, epoch: E1, busy: false }))
  const rows: { text?: string; thread_id?: string }[] = []
  // one bridge process; a second one (after an update, a crash, a supervisor restart of the bridge) is a new context
  const bridge = () =>
    ({
      paths: { home },
      env: { mainSdk: true },
      clock: { now: () => at, setTimeout() {}, clearTimeout() {} },
      log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
      config: { config: { default_thread: 'general' }, thread: (id: string) => ({ id, name: id }) },
      schedules: undefined,
      store: {
        addMessage: (m: { text?: string }) => void rows.push(m),
        outboxGet: () => undefined,
        deleteMessage() {},
      },
      transport: { sendDurable: async () => undefined },
    }) as never
  writeMcpNeeds(home, { epoch: E1, at, servers: [{ name: 'docs', host: 'mcp.example.com' }] })
  writeThreadNeeds(home, 'work', ['docs'])

  const first = bridge()
  await raiseMcpSignInCards(first)
  await raiseMcpSignInCards(first)
  expect(rows.map((r) => r.text)).toEqual(['Sign in to docs', 'Sign in to docs from Main'])

  // the bridge restarts; Main (same epoch) and the thread session are untouched and nothing about docs changed
  const second = bridge()
  await raiseMcpSignInCards(second)
  expect(rows.map((r) => r.text)).toEqual(['Sign in to docs', 'Sign in to docs from Main'])
})
