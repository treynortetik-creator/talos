// The live wiring of the Slack bot tokens (#1812): a real live bridge answers the op on its hub socket, and the status key is written
// into a real config.json by the bridge's own writer (rev bumped once per change, never for a repeat).
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretStore } from '@talos-app/protocol'
import { fakeClock, loadExampleConfig } from '@talos-app/testkit'
import { callBridge } from '../src/cli-link.ts'
import { paths } from '../src/config.ts'
import { ConfigFile } from '../src/config-file.ts'
import { peerEnvIsAgent } from '../src/hub/peer-agent.ts'
import { nullLogger } from '../src/log.ts'
import { slackBotsFor } from '../src/slack-bots-wiring.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const TOKEN = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

describe('a live bridge', () => {
  test('answers slack_bot_token on hub.sock: a relay that does not list the feature gets "Update your relay first."', async () => {
    h = await startHarness()
    expect(h.bridge.ctx.slackBots).toBeDefined()
    const r = await callBridge(
      paths(h.home).hubSock,
      'slack_bot_token',
      { connection: CONN, token: TOKEN },
      { terminal: true },
    ).catch((e) => e as Error)
    // inside an agent session this test process is the socket peer and its environment says so: the hub refuses it (slack-op-terminal.test.ts)
    if (peerEnvIsAgent(process.pid) === true) expect((r as Error).message).toMatch(/at a terminal/)
    else expect(r).toEqual({ say: 'Update your relay first.', ok: false })
    // an old relay: the bridge writes no status key at all, so the page shows no row
    expect(JSON.parse(readFileSync(join(h.home, 'config.json'), 'utf8')).slack_reply).toBeUndefined()
  })
})

describe('the status writer', () => {
  test('writes slack_reply into config.json once per change', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'config.json'), JSON.stringify(loadExampleConfig('default')), { mode: 0o600 })
    const config = new ConfigFile(join(home, 'config.json'))
    config.load()
    const rev = config.config.rev
    const items = new Map<string, string>()
    const store = {
      backend: 'file_0600',
      strength: 'file',
      get: async (s: string, a: string) => items.get(`${s}/${a}`),
      set: async (s: string, a: string, v: string) => void items.set(`${s}/${a}`, v),
      delete: async (s: string, a: string) => void items.delete(`${s}/${a}`),
      has: async (s: string, a: string) => items.has(`${s}/${a}`),
    } as SecretStore
    const http = {
      listSlackBots: async () => [
        { conn_id: CONN, name: 'Support', thread: 'th_0123456789abcdef012345', status: 'active' as const },
      ],
      getSlackBot: async () => ({ kind: 'gone' as const }),
    }
    const clock = fakeClock('2031-03-05T10:00:00.000Z')
    const bots = slackBotsFor({ env: { home }, http, clock, log: nullLogger, config } as never, {
      store: async () => store,
      fetch: (async () => Response.json({})) as never,
    })
    bots.onReady(['slack-bot-read/1'])
    await bots.idle()
    const onDisk = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
    expect(onDisk.slack_reply).toEqual({ [CONN]: { name: 'Support', status: 'none' } })
    expect(config.config.rev).toBe(rev + 1)
    clock.advance(600_000)
    await bots.idle()
    expect(config.config.rev).toBe(rev + 1) // the same status again: no write
    bots.stop()
  })
})

describe('talos-app doctor', () => {
  test('with a token saved in the home, nothing it prints carries the token', async () => {
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { runCli } = await import('../src/cli.ts')
    const { fileSecretStore } = await import('../src/secrets/store.ts')
    const { SLACK_BOT_SERVICE } = await import('../src/slack-bots.ts')
    const { readyClaude } = await import('./ready-claude.ts')
    h = await startHarness({ startBridge: false })
    await fileSecretStore(join(h.home, 'secrets')).set(
      SLACK_BOT_SERVICE,
      CONN,
      JSON.stringify({ token: TOKEN, user_id: 'U0BOT0001', team_id: 'T0TEAM001' }),
    )
    const out: string[] = []
    const err: string[] = []
    const io = {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    const agent = mkdtempSync(join(tmpdir(), 'slack-doctor-'))
    const claudeDir = mkdtempSync(join(tmpdir(), 'slack-doctor-user-'))
    const env = { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl, TALOS_SECRET_BACKEND: 'file_0600' }
    await runCli(['doctor', '--agent-dir', agent, '--claude-dir', claudeDir], io, env, {
      readReadiness: readyClaude,
      processes: () => [],
    })
    const text = [...out, ...err].join('\n')
    expect(text.length).toBeGreaterThan(100) // doctor did print
    expect(text).not.toContain('sentinelSECRET')
    expect(text).not.toContain(TOKEN)
  })
})
