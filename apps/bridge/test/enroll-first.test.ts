// The agent's first device ever, on an agent never set up, is the one pin after which the bridge greets (a Mac set up without
// the Mac app). Never for a set-up agent (a reinstalled bridge over it), never after a revoke-all (the device history is
// kept), never for a second device.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bindingMac,
  createDeviceKey,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
} from '@talos-app/protocol'
import { agentNeverSetUp, DEFAULT_PERSONA } from '../src/agent-setup-state.ts'
import { runCli } from '../src/cli.ts'
import { HELLO_CHOICES } from '../src/onboarding-hello.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

function agentFolder(files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-'))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  return dir
}
/** What install.sh leaves: the default CLAUDE.md render, and the hook's `later` from its first offer. */
const freshInstall = () =>
  agentFolder({
    'CLAUDE.md': `# Talos\n\n${DEFAULT_PERSONA}\n`,
    '.agent-state/onboarding.json': JSON.stringify({ state: 'later', wave: 1 }),
  })
const progressDone = (n: number) =>
  Array.from({ length: 8 }, (_, i) => `| ${i + 1} | wave | ${i < n ? 'done' : 'todo'} | |`).join('\n')

async function pinOne(name = 'iPhone') {
  const out: string[] = []
  let skew = 0
  const io = {
    out: (l: string) => out.push(l),
    err: () => {},
    prompt: async () => {
      skew += 600
      return 'y'
    },
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 20))),
    now: () => Date.now() + skew,
  }
  const done = runCli(['enroll', '--no-qr'], io, { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl })
  await waitFor(() => out.some((l) => l.includes('/enroll#')), 3000, 'the link')
  const code = (out.find((l) => l.includes('/enroll#')) as string).split('#')[1] as string
  const dev = await createDeviceKey()
  h.relay.sendToBridge({
    type: 'device.enrolled',
    device: { id: dev.deviceId, name, pubkey_jwk: dev.publicJwk },
    binding: bindingMac(deriveEnrollBind(code), dev.deviceId, dev.publicJwk),
    code_id: enrollCodeId(enrollAuthHash(deriveEnrollAuth(code))),
    credential_id: 'cred-1',
  })
  await done
  await h.bridge.enrollment.poll()
  return h.relay.expectFrame('device.pinned', (f) => f.device_id === dev.deviceId, { direction: 'from_bridge' })
}

const greetings = () =>
  h.relay.frames.filter((r) => {
    const m = (r.raw as { message?: { choices?: string[] } }).message
    return r.direction === 'from_bridge' && m?.choices?.[0] === HELLO_CHOICES[0]
  }).length

describe('the greeting after a pin', () => {
  test('the first device on a fresh agent is greeted, and only that one', async () => {
    h = await startHarness({ pinApp: false, bridge: { undo: { agentDir: freshInstall() } } })
    const one = await pinOne()
    expect(one.ok).toBe(true)
    expect(one.first).toBeUndefined() // an older app would start the interview on it
    expect(greetings()).toBe(1)
    const two = await pinOne('second phone')
    expect(two.ok).toBe(true)
    expect(greetings()).toBe(1)
  })

  test('a setup window closed before its end: greeted once, not while it is open', async () => {
    const realHome = process.env.HOME
    process.env.HOME = mkdtempSync(join(tmpdir(), 'home-'))
    try {
      const app = join(process.env.HOME, 'Library/Application Support/app.talos.desktop')
      mkdirSync(app, { recursive: true })
      writeFileSync(join(app, 'setup-in-progress'), '')
      h = await startHarness({ pinApp: false, bridge: { undo: { agentDir: freshInstall() } } })
      expect((await pinOne('this Mac')).ok).toBe(true)
      expect(greetings()).toBe(0)
      writeFileSync(join(app, 'setup-dismissed'), '')
      await h.bridge.enrollment.poll()
      await h.bridge.enrollment.poll()
      await waitFor(() => greetings() > 0, 3000, 'the greeting')
      expect(greetings()).toBe(1)
    } finally {
      if (realHome === undefined) delete process.env.HOME
      else process.env.HOME = realHome
    }
  })

  test('a reinstalled bridge (no devices) over a set-up agent: no greeting', async () => {
    const dir = agentFolder({
      'CLAUDE.md': '# My agent\n\nYou are Ada, my research partner.\n', // tuned, and no onboarding.json (an older kit)
    })
    h = await startHarness({ pinApp: false, bridge: { undo: { agentDir: dir } } })
    expect((await pinOne()).ok).toBe(true)
    expect(greetings()).toBe(0)
  })

  test("after a revoke-all on the owner's agent: the revoked devices still count, no second greeting", async () => {
    h = await startHarness({ pinApp: false, bridge: { undo: { agentDir: freshInstall() } } })
    const one = await pinOne()
    h.bridge.ctx.devices.revoke(one.device_id, new Date().toISOString())
    expect(h.bridge.ctx.devices.list().every((d) => d.revoked_at)).toBe(true)
    expect((await pinOne('new phone')).ok).toBe(true)
    expect(greetings()).toBe(1)
  })
})

describe('agentNeverSetUp', () => {
  const fresh = `# Talos\n\n${DEFAULT_PERSONA}\n`
  test('a fresh install: an untuned CLAUDE.md, before or after the hook first offered', () => {
    expect(agentNeverSetUp(freshInstall())).toBe(true)
    expect(agentNeverSetUp(agentFolder({ 'CLAUDE.md': fresh }))).toBe(true)
    expect(agentNeverSetUp(agentFolder({ 'CLAUDE.md': '<!-- talos:placeholder -->' }))).toBe(true)
    expect(
      agentNeverSetUp(agentFolder({ 'CLAUDE.md': fresh, '.agent-state/onboarding.json': '{"state":"not_offered"}' })),
    ).toBe(true)
  })
  test('set up, started, or chosen: not fresh', () => {
    for (const state of ['in_progress', 'declined', 'done'])
      expect(
        agentNeverSetUp(agentFolder({ 'CLAUDE.md': fresh, '.agent-state/onboarding.json': JSON.stringify({ state }) })),
      ).toBe(false)
    // `later` past wave 1, with or without the progress file: someone answered
    expect(
      agentNeverSetUp(
        agentFolder({ 'CLAUDE.md': fresh, '.agent-state/onboarding.json': '{"state":"later","wave":4}' }),
      ),
    ).toBe(false)
    expect(agentNeverSetUp(agentFolder({ 'CLAUDE.md': fresh, 'wiki/_onboarding-progress.md': progressDone(1) }))).toBe(
      false,
    )
    expect(agentNeverSetUp(agentFolder({ 'CLAUDE.md': fresh, 'wiki/_onboarding-progress.md': progressDone(8) }))).toBe(
      false,
    )
  })
  test('a tuned CLAUDE.md is a set-up agent, even when the hook wrote `later` (an owner who ignored the offer)', () => {
    expect(
      agentNeverSetUp(
        agentFolder({
          'CLAUDE.md': 'You are Ada, my research partner.',
          '.agent-state/onboarding.json': '{"state":"later","wave":1}',
        }),
      ),
    ).toBe(false)
    expect(agentNeverSetUp(agentFolder({ 'CLAUDE.md': 'You are my agent.' }))).toBe(false)
  })
})
