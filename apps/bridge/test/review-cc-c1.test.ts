import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { permissionFixture } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { startHarness } from './helpers.ts'

const tmp = (p = 'cc-c1-review-') => realpathSync(mkdtempSync(join(tmpdir(), p)))
function cliIO(answer: string | (() => string) = 'y') {
  const out: string[] = []
  return {
    out,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => out.push(l),
      prompt: async () => (typeof answer === 'string' ? answer : answer()),
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}
const settings = (dir: string) => join(dir, '.claude', 'settings.json')

test('a 0600 settings file (it can hold `env` secrets) stays 0600', async () => {
  const agent = tmp()
  mkdirSync(join(agent, '.claude'))
  writeFileSync(settings(agent), JSON.stringify({ env: { SOME_TOKEN: 'x' } }), { mode: 0o600 })
  expect(await runCli(['install-ask-rules', '--agent-dir', agent], cliIO('y').io)).toBe(0)
  expect(statSync(settings(agent)).mode & 0o777).toBe(0o600)
})

describe('install-ask-rules never follows an agent-made link into the Claude config or the Talos home', () => {
  // the agent can make links in its own folder; the owner's command must never become a write the agent may not make
  const run = (agent: string, claudeDir: string, home: string) =>
    runCli(['install-ask-rules', '--agent-dir', agent, '--claude-dir', claudeDir], cliIO('y').io, {
      TALOS_APP_HOME: home,
    })

  test('.claude/settings.json linked to the user settings is refused, and the user file is unchanged', async () => {
    const agent = tmp()
    const claudeDir = tmp('cc-c1-claude-')
    const home = tmp('cc-c1-home-')
    const user = join(claudeDir, 'settings.json')
    writeFileSync(user, JSON.stringify({ model: 'opus' }))
    mkdirSync(join(agent, '.claude'))
    symlinkSync(user, settings(agent))
    expect(await run(agent, claudeDir, home)).not.toBe(0)
    expect(readFileSync(user, 'utf8')).toBe(JSON.stringify({ model: 'opus' }))
  })

  test('a .claude folder linked into the Talos home is refused, even with no settings file there yet', async () => {
    const agent = tmp()
    const claudeDir = tmp('cc-c1-claude-')
    const home = tmp('cc-c1-home-')
    mkdirSync(join(home, 'guards'))
    symlinkSync(join(home, 'guards'), join(agent, '.claude'))
    expect(await run(agent, claudeDir, home)).not.toBe(0)
    expect(existsSync(join(home, 'guards', 'settings.json'))).toBe(false)
  })
})

test('permission_relay set to false: a pending card can no longer send allow', async () => {
  const h = await startHarness()
  try {
    h.bridge.ctx.config.config.permission_relay = true
    h.bridge.setClientVersion(() => '2.1.312')
    h.bridge.setPermissionSender(async () => {})
    const fx = permissionFixture('plain_bash').params
    await h.bridge.ctx.permission.onRequest(fx)
    const card = (
      await h.relay.expectFrame(
        'card.create',
        (f) => (f.card.payload as { request_id?: string })?.request_id === fx.request_id,
        { direction: 'from_bridge' },
      )
    ).card
    // the owner switches phone approvals off (lost phone, changed their mind)
    h.bridge.ctx.config.config.permission_relay = false
    expect(h.bridge.ctx.permission.precheck(card.id, 'primary')).toMatchObject({
      handled: true,
      ok: false,
      code: 'permission_closed',
    })
  } finally {
    await h.stop()
  }
})
