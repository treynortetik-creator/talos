import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  bindingMac,
  createDeviceKey,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  fingerprintWords,
  newEnrollCode,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { EnrollFiles } from '../src/enroll-files.ts'
import { addPinnedDevice, type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(10_000)) // above the waits of one test, on a slow machine too

let h: Harness
afterEach(async () => h?.stop())

type Cli = {
  out: string[]
  err: string[]
  prompts: string[]
  io: Parameters<typeof runCli>[1]
  answer: { value: string }
}
function cli(): Cli {
  const out: string[] = []
  const err: string[] = []
  const prompts: string[] = []
  const answer = { value: 'y' }
  let skew = 0 // a person reads the words before answering: the prompt moves this io's clock on 600 ms
  return {
    out,
    err,
    prompts,
    answer,
    io: {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async (q) => {
        prompts.push(q)
        skew += 600
        return answer.value
      },
      sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
      now: () => Date.now() + skew,
    },
  }
}

const env = (hh: Harness, extra: Record<string, string> = {}) => ({
  TALOS_APP_HOME: hh.home,
  TALOS_APP_RELAY_URL: hh.relay.httpUrl,
  ...extra,
})

/** Runs `talos-app enroll` in the background and returns once it has printed the link. */
async function startEnroll(hh: Harness, c: Cli, extra: Record<string, string> = {}) {
  const done = runCli(['enroll', '--label', 'phone'], c.io, env(hh, extra))
  await waitFor(() => c.out.some((l) => l.includes('/enroll#')), 3000, 'the enroll link')
  const link = c.out.find((l) => l.includes('/enroll#')) as string
  const code = link.split('#')[1] as string
  const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
  return { done, code, codeId, link }
}

async function enrolled(code: string, codeId: string, over: { badBinding?: boolean; name?: string } = {}) {
  const dev = await createDeviceKey()
  const binding = bindingMac(deriveEnrollBind(over.badBinding ? newEnrollCode() : code), dev.deviceId, dev.publicJwk)
  return {
    dev,
    frame: {
      type: 'device.enrolled',
      device: { id: dev.deviceId, name: over.name ?? 'iPhone (Home Screen)', pubkey_jwk: dev.publicJwk },
      binding,
      code_id: codeId,
      credential_id: 'cred-1',
    },
  }
}

describe('enrollment (Mac side)', () => {
  test('enroll writes the pending file, sends ONLY the hash to the relay, and prints the link', async () => {
    h = await startHarness({ startBridge: false })
    const c = cli()
    const { done, code, codeId, link } = await startEnroll(h, c)
    expect(link).toBe(`${h.relay.httpUrl}/enroll#${code}`)
    const files = new EnrollFiles(paths(h.home).enrollPending)
    const pending = files.readPending(codeId)
    expect(pending?.code).toBe(code)
    expect(pending?.label).toBe('phone')
    const req = h.relay.http.find((r) => r.path === '/bridge/enroll')
    const sent = JSON.parse(req?.body.toString() ?? '{}')
    expect(sent.code_auth_hash).toBe(enrollAuthHash(deriveEnrollAuth(code)))
    expect(sent.code_id).toBe(codeId)
    expect(JSON.stringify(sent)).not.toContain(code)
    expect(JSON.stringify(sent)).not.toContain(deriveEnrollAuth(code)) // not even code_auth itself
    expect(req?.status).toBe(200)
    c.io.now = () => Date.now() + 11 * 60_000 // make the foreground wait give up
    await done
  })

  test('device.enrolled with a valid binding writes the confirm file; y pins, sends device.pinned{ok:true} and posts a system message', async () => {
    h = await startHarness()
    const c = cli()
    const e = await startEnroll(h, c)
    const { dev, frame } = await enrolled(e.code, e.codeId)
    h.relay.sendToBridge(frame)
    await e.done // the CLI saw the confirm file and prompted
    expect(c.prompts).toEqual([`Pin "iPhone (Home Screen)" [${fingerprintWords(dev.deviceId).join(' ')}]? [y/N] `])
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeUndefined() // not pinned until the live bridge acts on the answer
    await h.bridge.enrollment.poll()
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toEqual(dev.publicJwk)
    const pinned = await h.relay.expectFrame('device.pinned', (f) => f.device_id === dev.deviceId, {
      direction: 'from_bridge',
    })
    expect(pinned.ok).toBe(true)
    const read = await h.bridge.callTool('read_thread', { thread_id: 'general' })
    expect(JSON.stringify(read)).toContain('device-supplied name (untrusted text): ')
    // the pending files are gone, and the stored entry carries the fingerprint
    expect(readdirSync(paths(h.home).enrollPending)).toEqual([])
    const stored = JSON.parse(readFileSync(paths(h.home).devicesJson, 'utf8')).devices.find(
      (d: { id: string }) => d.id === dev.deviceId,
    )
    expect(stored.fingerprint).toEqual([...fingerprintWords(dev.deviceId)])
    // and the newly pinned device can now talk to the agent
    const { FakeApp } = await import('@talos-app/testkit')
    const app2 = new FakeApp({ relayWs: h.relay.wsBase, deviceKey: dev })
    await app2.connect()
    await app2.sendMessage('general', 'hello from the new device')
    await waitFor(() => h.notes.length > 0)
    // the pairing started no turn of its own: the agent's line comes with the next message, the device's own name still marked
    expect(h.notes[0]?.content).toBe('hello from the new device')
    await app2.close()
  })

  test('N does not pin: device.pinned{ok:false, reason:declined}', async () => {
    h = await startHarness()
    const c = cli()
    c.answer.value = 'N'
    const e = await startEnroll(h, c)
    const { dev, frame } = await enrolled(e.code, e.codeId)
    h.relay.sendToBridge(frame)
    await e.done
    await h.bridge.enrollment.poll()
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeUndefined()
    const pinned = await h.relay.expectFrame('device.pinned', (f) => f.device_id === dev.deviceId, {
      direction: 'from_bridge',
    })
    expect(pinned.ok).toBe(false)
    expect(pinned.reason).toBe('declined')
    expect(readdirSync(paths(h.home).enrollPending)).toEqual([])
    expect(h.notes).toHaveLength(0)
  }) // three whole enrollments: ~6 s alone, past 20 s under a full gate (2026-11-15)

  test('a bad binding is device.pinned{ok:false, reason:bad_binding} and no confirm file is written', async () => {
    h = await startHarness()
    const c = cli()
    const e = await startEnroll(h, c)
    const { dev, frame } = await enrolled(e.code, e.codeId, { badBinding: true })
    h.relay.sendToBridge(frame)
    const pinned = await h.relay.expectFrame('device.pinned', (f) => f.device_id === dev.deviceId, {
      direction: 'from_bridge',
    })
    expect(pinned.ok).toBe(false)
    expect(pinned.reason).toBe('bad_binding')
    expect(new EnrollFiles(paths(h.home).enrollPending).readConfirm(e.codeId)).toBeUndefined()
    // a binding with a device id that is not the id of the key is refused too
    const other = await createDeviceKey()
    const swapped = { ...frame, device: { ...frame.device, id: other.deviceId } }
    h.relay.sendToBridge(swapped)
    const p2 = await h.relay.expectFrame('device.pinned', (f) => f.device_id === other.deviceId, {
      direction: 'from_bridge',
    })
    expect(p2.reason).toBe('bad_binding')
    c.io.now = () => Date.now() + 11 * 60_000
    await e.done
  })

  test('a revoked device id is never re-pinned', async () => {
    h = await startHarness()
    const c = cli()
    const e = await startEnroll(h, c)
    const { dev, frame } = await enrolled(e.code, e.codeId)
    h.bridge.ctx.devices.revoke(dev.deviceId, new Date().toISOString())
    h.relay.sendToBridge(frame)
    const pinned = await h.relay.expectFrame('device.pinned', (f) => f.device_id === dev.deviceId, {
      direction: 'from_bridge',
    })
    expect(pinned.reason).toBe('revoked')
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeUndefined()
    // even a y answered later (e.g. a stale confirm file) does not pin it
    new EnrollFiles(paths(h.home).enrollPending).writeConfirm(e.codeId, {
      device_id: dev.deviceId,
      name: 'x',
      fingerprint: [],
      pubkey_jwk: dev.publicJwk,
      created_at: new Date().toISOString(),
    })
    new EnrollFiles(paths(h.home).enrollPending).writeAnswer(e.codeId, { yes: true, device_id: dev.deviceId })
    await h.bridge.enrollment.poll()
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeUndefined()
    c.io.now = () => Date.now() + 11 * 60_000
    await e.done
  })

  test('a pending code survives a bridge restart', async () => {
    h = await startHarness({ startBridge: false })
    const c = cli()
    const e = await startEnroll(h, c)
    await h.bridge.stop()
    const { Bridge } = await import('../src/bridge.ts')
    const { nullLogger } = await import('../src/log.ts')
    const b2 = await Bridge.create({ env: h.bridge.ctx.env, logger: nullLogger, inbound: { settleMs: 10 } })
    b2.setEmit(async () => {})
    b2.start()
    await h.relay.expectFrame('ready', () => true, { direction: 'to_bridge' })
    const { dev, frame } = await enrolled(e.code, e.codeId)
    h.relay.sendToBridge(frame)
    await waitFor(() => Boolean(new EnrollFiles(paths(h.home).enrollPending).readConfirm(e.codeId)))
    await e.done
    await b2.enrollment.poll()
    expect(b2.ctx.devices.pinnedKey(dev.deviceId)).toEqual(dev.publicJwk)
    await b2.stop()
  })

  test('an unanswered prompt times out after 10 minutes as declined, and old pending codes are removed after 24 h', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    const files = new EnrollFiles(paths(h.home).enrollPending)
    const code = newEnrollCode()
    const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
    files.writePending(codeId, { code, created_at: clock.iso(), expires_at: clock.iso() })
    const { dev, frame } = await enrolled(code, codeId)
    h.relay.sendToBridge(frame)
    await waitFor(() => Boolean(files.readConfirm(codeId)))
    await pastClaimDeadline(clock, 9 * 60_000)
    await h.bridge.enrollment.poll()
    expect(files.readConfirm(codeId)).toBeDefined()
    await pastClaimDeadline(clock, 2 * 60_000)
    await h.bridge.enrollment.poll()
    expect(files.readConfirm(codeId)).toBeUndefined()
    const pinned = await h.relay.expectFrame('device.pinned', (f) => f.device_id === dev.deviceId, {
      direction: 'from_bridge',
    })
    expect(pinned.reason).toBe('declined')
    const code2 = newEnrollCode()
    const id2 = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code2)))
    files.writePending(id2, { code: code2, created_at: clock.iso(), expires_at: clock.iso() })
    clock.set(clock.now() + 25 * 3600_000)
    await h.bridge.enrollment.poll()
    expect(existsSync(join(paths(h.home).enrollPending, `${id2}.json`))).toBe(false)
  })

  test('device.revoked from the app marks devices.json and the revoked device can no longer talk to the agent', async () => {
    h = await startHarness()
    h.relay.sendToBridge({ type: 'device.revoked', device_id: h.app.device.deviceId })
    await waitFor(() => h.bridge.ctx.devices.isRevoked(h.app.device.deviceId))
    await h.app.sendMessage('general', 'still me?')
    await h.waitNotes(2)
    expect(h.notes.map((n) => n.meta.kind)).toEqual(['system', 'system'])
    expect(h.notes.some((n) => n.content === 'still me?')).toBe(false)
  })

  test('`devices revoke` marks devices.json and calls POST /bridge/devices/<id>/revoke', async () => {
    h = await startHarness({ startBridge: false, cliStub: true })
    addPinnedDevice(h.home)
    const c2 = cli()
    expect(await runCli(['devices', 'revoke', h.app.device.deviceId], c2.io, env(h))).toBe(0)
    const req = h.relay.http.find((r) => r.path === `/bridge/devices/${h.app.device.deviceId}/revoke`)
    expect(req?.method).toBe('POST')
    expect(req?.status).toBe(200)
    expect(h.bridge.ctx.devices.isRevoked(h.app.device.deviceId)).toBe(true)
  })
})
