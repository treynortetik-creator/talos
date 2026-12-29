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
import { t } from '@talos-app/testkit'
import { paths } from '../src/config.ts'
import { EnrollFiles } from '../src/enroll-files.ts'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(20_000))

let h: Harness
afterEach(async () => h?.stop())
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

test('cancelling during verification invalidates the code', async () => {
  const a = await arriving()
  const checking = h.bridge.enrollment.onEnrolled(a.frame as Parameters<typeof h.bridge.enrollment.onEnrolled>[0])
  a.files.removeAll(a.codeId)
  await checking
  await a.refused()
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
