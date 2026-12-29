// #1812 R1-5: `slack_bot_token` is the owner's, typed at a terminal. The hub refuses it unless the line says `terminal: true` (as
// agent-cli.ts judges), and refuses it when the process at the other end of the socket (read by the kernel, not by the line) was started
// with CLAUDECODE or TALOS_APP_WORKER_NONCE in its environment. A same-user process that writes a raw line and claims a terminal is
// still trusted: docs/SECURITY.md says so.
import { afterEach, describe, expect, test } from 'bun:test'
import { type CliOpDeps, runCliOp } from '../src/cli-ops.ts'
import { peerRefused } from '../src/hub/peer-agent.ts'
import type { Harness } from './helpers.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const TOKEN = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'

const deps = (over: Partial<CliOpDeps>) =>
  ({
    http: {},
    devices: { list: () => [] },
    keyInfo: () => ({ publicKeyB64: 'k', keyId: 'k1' }),
    settingsLocked: () => false,
    now: () => 1,
    threadProblem: () => undefined,
    uploadFile: async () => ({}),
    sendDurable: async () => ({ state: 'acked' }),
    slackBots: { setToken: async () => 'Saved: x.', removeToken: async () => 'Removed.' },
    ...over,
  }) as unknown as CliOpDeps

describe('the op at the hub', () => {
  test('without terminal: true it is refused, for a token and for --remove', async () => {
    for (const args of [
      { connection: CONN, token: TOKEN },
      { connection: CONN, remove: true },
    ]) {
      const r = await runCliOp(deps({}), 'c_1', 'slack_bot_token', args)
      expect(r).toMatchObject({ ok: false, code: 'not_terminal' })
      expect(JSON.stringify(r)).not.toContain('sentinelSECRET')
    }
  })

  test('with terminal: true it runs', async () => {
    const r = await runCliOp(deps({ terminal: true }), 'c_1', 'slack_bot_token', { connection: CONN, token: TOKEN })
    expect(r).toMatchObject({ ok: true })
  })

  test('with a peer process that carries agent markers it is refused, even with terminal: true', async () => {
    const r = await runCliOp(deps({ terminal: true, peerIsAgent: () => true }), 'c_1', 'slack_bot_token', {
      connection: CONN,
      token: TOKEN,
    })
    expect(r).toMatchObject({ ok: false, code: 'not_terminal' })
  })
})

describe('the peer is refused when it cannot be told', () => {
  test('Linux fails closed: /proc/<pid>/environ of a same-user process is always readable, so unreadable or no pid is refused', () => {
    expect(peerRefused(undefined, 'linux')).toBe(true)
    expect(peerRefused(2 ** 30, 'linux')).toBe(true) // no such process: nothing to read
  })
})

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
