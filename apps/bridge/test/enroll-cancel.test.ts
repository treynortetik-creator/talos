// Cancelling `talos-app enroll` (the Mac app's Cancel sends SIGTERM to its own enroll child): the one-time code must not stay on
// disk. The real CLI runs in a pty, as the Mac app runs it, and gets the real signal.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  bindingMac,
  createDeviceKey,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
} from '@talos-app/protocol'
import { bridgeChildEnv, t } from '@talos-app/testkit'
import { paths } from '../src/config.ts'
import { EnrollFiles } from '../src/enroll-files.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(20_000))

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

let h: Harness
let child: ReturnType<typeof startCli>['proc'] | undefined
afterEach(async () => {
  child?.kill('SIGKILL')
  await child?.exited
  child = undefined
  await h?.stop()
})

function startCli(home: string, relayUrl: string, args: string[]) {
  const seen = { text: '' }
  const argv = [process.execPath, CLI, 'enroll', '--label', 'phone', ...args]
  const proc = Bun.spawn(argv, {
    // as before, only the path and the test's own folder: bridgeChildEnv makes it the CLI's test root
    env: bridgeChildEnv(
      argv,
      { HOME: home, TALOS_APP_HOME: home, TALOS_TEST_ROOT: home, TALOS_APP_RELAY_URL: relayUrl },
      { PATH: process.env.PATH },
    ).env,
    terminal: {
      cols: 400,
      rows: 60,
      data: (_t, bytes) => {
        seen.text += Buffer.from(bytes).toString('utf8')
      },
    },
  })
  return { proc, seen }
}

/** The CLI in a pty, up to its link. */
async function linkShown(args: string[]) {
  const { proc, seen } = startCli(h.home, h.relay.httpUrl, args)
  child = proc
  await waitFor(() => /\/enroll#[0-9A-Z]{26}/i.test(seen.text), 15_000, 'the enroll link')
  const code = /\/enroll#([0-9A-Z]{26})/i.exec(seen.text)?.[1] as string
  const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
  const files = new EnrollFiles(paths(h.home).enrollPending)
  expect(files.readPending(codeId)?.code).toBe(code)
  return { proc, seen, code, codeId, files }
}

async function deviceFor(code: string, codeId: string) {
  const dev = await createDeviceKey()
  const frame = {
    type: 'device.enrolled' as const,
    device: { id: dev.deviceId, name: 'iPhone', pubkey_jwk: dev.publicJwk },
    binding: bindingMac(deriveEnrollBind(code), dev.deviceId, dev.publicJwk),
    code_id: codeId,
    credential_id: 'cred-1',
  }
  return { dev, frame }
}

const left = () => readdirSync(paths(h.home).enrollPending)

describe('enroll cancelled with SIGTERM', () => {
  for (const args of [['--no-qr'], ['--json']])
    test(`${args[0]}: the pending file with its code is gone, and another code is left alone`, async () => {
      h = await startHarness({ startBridge: false })
      const other = newEnrollCode()
      const otherId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(other)))
      const at = new Date().toISOString()
      const r = await linkShown(args)
      r.files.writePending(otherId, { code: other, created_at: at, expires_at: at })
      r.proc.kill('SIGTERM')
      expect(await r.proc.exited).toBe(143)
      expect(left()).toEqual([`${otherId}.json`])
    })

  test('while the relay has not answered yet: the code is already on disk, and goes too', async () => {
    h = await startHarness({ startBridge: false })
    let asked = false
    const slow = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        if (new URL(req.url).pathname !== '/bridge/enroll') return new Response('', { status: 404 })
        asked = true
        return new Promise<Response>(() => {})
      },
    })
    try {
      const { proc } = startCli(h.home, `http://127.0.0.1:${slow.port}`, ['--no-qr'])
      child = proc
      await waitFor(() => asked, 15_000, 'the call to the relay')
      expect(left()).toHaveLength(1)
      proc.kill('SIGTERM')
      expect(await proc.exited).toBe(143)
      expect(left()).toEqual([])
    } finally {
      await slow.stop(true)
    }
  })

  test('with the four words on screen: answered no, so the bridge tells the phone and removes the code', async () => {
    h = await startHarness()
    const r = await linkShown(['--no-qr'])
    const { dev, frame } = await deviceFor(r.code, r.codeId)
    h.relay.sendToBridge(frame)
    await waitFor(() => r.seen.text.includes('? [y/N]'), 5000, 'the question')
    r.proc.kill('SIGTERM')
    expect(await r.proc.exited).toBe(143)
    await h.bridge.enrollment.poll() // the harness has no file watchers; the live bridge acts on the file change
    const f = await h.relay.expectFrame('device.pinned', (x) => x.device_id === dev.deviceId, {
      direction: 'from_bridge',
    })
    expect(f).toMatchObject({ ok: false, reason: 'declined' })
    expect(left()).toEqual([])
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeUndefined()
  })
})

test("the Mac app's terminal closing (SIGHUP, --no-qr) removes the code too", async () => {
  h = await startHarness({ startBridge: false })
  const r = await linkShown(['--no-qr'])
  r.proc.kill('SIGHUP')
  expect(await r.proc.exited).toBe(129)
  expect(left()).toEqual([])
})

describe('what a cancel must not touch', () => {
  // The CLI says "`talos-app enroll --confirm` answers later" beside Ctrl-C, and SETUP.md says it of a closed terminal. Only the
  // Mac app's own terminal (`--no-qr`) is different: nobody can come back to a code its window showed.
  for (const [sig, args] of [
    ['SIGINT', ['--no-qr']],
    ['SIGINT', []],
    ['SIGHUP', []],
    ['SIGHUP', ['--json']],
  ] as const)
    test(`${sig} (Ctrl-C, a closed terminal) keeps the code for enroll --confirm: ${args[0] ?? 'a person'}`, async () => {
      h = await startHarness({ startBridge: false })
      const r = await linkShown([...args])
      r.proc.kill(sig)
      await r.proc.exited
      expect(r.files.readPending(r.codeId)?.code).toBe(r.code)
    })

  test("the owner's yes that the bridge has not acted on yet stands", async () => {
    h = await startHarness({ startBridge: false })
    const files = new EnrollFiles(paths(h.home).enrollPending)
    const code = newEnrollCode()
    const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
    const { dev } = await deviceFor(code, codeId)
    const at = new Date().toISOString()
    files.writePending(codeId, { code, created_at: at, expires_at: at })
    files.writeConfirm(codeId, {
      device_id: dev.deviceId,
      name: 'iPhone',
      fingerprint: [],
      pubkey_jwk: dev.publicJwk,
      created_at: at,
    })
    files.writeAnswer(codeId, { yes: true, device_id: dev.deviceId })
    files.cancel(codeId)
    expect(files.readAnswer(codeId)).toEqual({ yes: true, device_id: dev.deviceId })
    expect(files.readPending(codeId)).toBeDefined()
  })
})

test('a code cancelled while the bridge checks the device: refused, and no question is left on disk', async () => {
  h = await startHarness()
  const files = new EnrollFiles(paths(h.home).enrollPending)
  const code = newEnrollCode()
  const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
  const at = new Date().toISOString()
  files.writePending(codeId, { code, created_at: at, expires_at: at })
  const { dev, frame } = await deviceFor(code, codeId)
  const checking = h.bridge.enrollment.onEnrolled(frame as Parameters<typeof h.bridge.enrollment.onEnrolled>[0])
  files.removeAll(codeId)
  await checking
  expect(left()).toEqual([])
  const f = await h.relay.expectFrame('device.pinned', (x) => x.device_id === dev.deviceId, {
    direction: 'from_bridge',
  })
  expect(f).toMatchObject({ ok: false, reason: 'code_unknown' })
})

/** A code on disk and a device about to use it, with the live bridge running. */
async function arriving() {
  h = await startHarness()
  const files = new EnrollFiles(paths(h.home).enrollPending)
  const code = newEnrollCode()
  const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
  const at = new Date(h.bridge.ctx.clock.now()).toISOString()
  files.writePending(codeId, { code, created_at: at, expires_at: at })
  const { dev, frame: body } = await deviceFor(code, codeId)
  const frame = { v: 1 as const, id: 'enrolled-1', ts: at, ...body }
  const question = {
    device_id: dev.deviceId,
    name: 'iPhone',
    fingerprint: [],
    pubkey_jwk: dev.publicJwk,
    created_at: at,
  }
  const refusals = () =>
    h.relay.frames.filter((x) => x.direction === 'from_bridge' && x.frame.type === 'device.pinned').map((x) => x.frame)
  const refused = async () => {
    await h.relay.expectFrame('device.pinned', (x) => x.device_id === dev.deviceId, { direction: 'from_bridge' })
    await h.bridge.enrollment.poll() // and not a second time
    expect(refusals()).toMatchObject([{ device_id: dev.deviceId, ok: false, reason: 'code_unknown' }])
    expect(left()).toEqual([])
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeUndefined()
  }
  return { files, codeId, dev, frame, question, refusals, refused }
}

// The program and the live bridge are two processes: the code can go before, between or after any two file steps of the bridge.
describe('a code dropped the moment a device uses it: the device is told, and nothing is left on disk', () => {
  test('before the bridge hears of the device', async () => {
    const a = await arriving()
    a.files.cancel(a.codeId)
    await h.bridge.enrollment.onEnrolled(a.frame)
    await a.refused()
  })

  test('the no cannot be written (a full disk): the code goes instead', async () => {
    const a = await arriving()
    a.files.writeConfirm(a.codeId, a.question)
    a.files.writeAnswer = () => {
      throw new Error('ENOSPC')
    }
    a.files.cancel(a.codeId)
    await h.bridge.enrollment.poll()
    await a.refused()
  })

  test('a yes beside a question whose code is gone pins nothing', async () => {
    const a = await arriving()
    a.files.writeConfirm(a.codeId, a.question)
    a.files.writeAnswer(a.codeId, { yes: true, device_id: a.dev.deviceId })
    unlinkSync(join(a.files.dir, `${a.codeId}.json`))
    await h.bridge.enrollment.poll()
    await a.refused()
  })

  test('a device that is already pinned is never told no by the clean-up', async () => {
    const a = await arriving()
    h.bridge.ctx.devices.pin({ id: a.dev.deviceId, name: 'iPhone', pubkey_jwk: a.dev.publicJwk }, a.question.created_at)
    a.files.removeAll(a.codeId)
    a.files.writeConfirm(a.codeId, a.question)
    await h.bridge.enrollment.poll()
    expect(left()).toEqual([])
    expect(a.refusals()).toEqual([])
    expect(h.bridge.ctx.devices.pinnedKey(a.dev.deviceId)).toBeDefined()
  })
})
