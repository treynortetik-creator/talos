// The live wiring of the Slack bot tokens (#1812): a real live bridge answers the op on its hub socket, and the status key is written
// into a real config.json by the bridge's own writer (rev bumped once per change, never for a repeat).
import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type Harness, startHarness } from './helpers.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const TOKEN = 'xox' + 'b-1234567890-sentinelSECRETvalue0001'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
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
