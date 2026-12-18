// #1812 R1-5: `slack_bot_token` is the owner's, typed at a terminal. The hub refuses it unless the line says `terminal: true` (as
// agent-cli.ts judges), and refuses it when the process at the other end of the socket (read by the kernel, not by the line) was started
// with CLAUDECODE or TALOS_APP_WORKER_NONCE in its environment. A same-user process that writes a raw line and claims a terminal is
// still trusted: docs/SECURITY.md says so.
import { afterEach, describe, expect, test } from 'bun:test'
import { BridgeRefusedError, callBridge } from '../src/cli-link.ts'
import { type CliOpDeps, runCliOp } from '../src/cli-ops.ts'
import { paths } from '../src/config.ts'
import { agentMarkers, peerEnvIsAgent, peerRefused } from '../src/hub/peer-agent.ts'
import { type Harness, startHarness } from './helpers.ts'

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

  test('a Mac keeps the old behaviour: ps -E may show nothing, so unknown is allowed (terminal: true alone)', () => {
    expect(peerRefused(undefined, 'darwin')).toBe(false)
    expect(peerRefused(2 ** 30, 'darwin')).toBe(false)
  })

  test('the op at the hub refuses when the peer is refused', async () => {
    const r = await runCliOp(deps({ terminal: true, peerIsAgent: () => true }), 'c_1', 'slack_bot_token', {
      connection: CONN,
      remove: true,
    })
    expect(r).toMatchObject({ ok: false, code: 'not_terminal' })
  })
})

describe('the peer environment', () => {
  test('markers are CLAUDECODE and TALOS_APP_WORKER_NONCE, as whole names', () => {
    expect(agentMarkers('PATH=/bin\0CLAUDECODE=1\0HOME=/h')).toBe(true)
    expect(agentMarkers('A=1\0TALOS_APP_WORKER_NONCE=abc')).toBe(true)
    expect(agentMarkers('A=1\0MYCLAUDECODE=1\0X_TALOS_APP_WORKER_NONCE=1')).toBe(false)
    expect(agentMarkers('PATH=/bin\0HOME=/h')).toBe(false)
  })

  // skip: /proc/<pid>/environ exists only on Linux (the Mac reads `ps -E`, which needs a Mac)
  test.skipIf(process.platform !== 'linux')('read from /proc for a real process', async () => {
    const run = (env: Record<string, string>) =>
      Bun.spawn(['sleep', '5'], { env: { PATH: process.env.PATH ?? '', ...env }, stdout: 'ignore', stderr: 'ignore' })
    const a = run({ CLAUDECODE: '1' })
    const b = run({ FOO: '1' })
    try {
      expect(peerEnvIsAgent(a.pid)).toBe(true)
      expect(peerEnvIsAgent(b.pid)).toBe(false)
      expect(peerEnvIsAgent(2 ** 30)).toBeUndefined() // cannot be read: unknown, not "not an agent"
    } finally {
      a.kill()
      b.kill()
    }
  })
})

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

describe('a live bridge', () => {
  test('a raw call without terminal is refused; the CLI path (terminal: true from a clean environment) is answered', async () => {
    h = await startHarness()
    const sock = paths(h.home).hubSock
    const e = await callBridge(sock, 'slack_bot_token', { connection: CONN, token: TOKEN }).catch((x) => x)
    expect(e).toBeInstanceOf(BridgeRefusedError)
    expect((e as BridgeRefusedError).code).toBe('not_terminal')
    const again = callBridge(sock, 'slack_bot_token', { connection: CONN, token: TOKEN }, { terminal: true })
    // this test process is itself the peer: inside an agent session its environment says so and the hub refuses it, as it should
    if (peerEnvIsAgent(process.pid) === true)
      expect(((await again.catch((x) => x)) as BridgeRefusedError).code).toBe('not_terminal')
    else expect(await again).toEqual({ say: 'Update your relay first.', ok: false })
  })
})
