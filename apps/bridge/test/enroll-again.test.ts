import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import {
  bindingMac,
  createDeviceKey,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
  signDeviceProof,
} from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { paths } from '../src/config.ts'
import { EnrollFiles } from '../src/enroll-files.ts'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

type Dev = Awaited<ReturnType<typeof createDeviceKey>>
const files = () => new EnrollFiles(paths(h.home).enrollPending)
const nonce = 'N'.repeat(43)

function newCode() {
  const code = newEnrollCode()
  const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
  const now = new Date(h.bridge.ctx.clock.now()).toISOString()
  files().writePending(codeId, { code, created_at: now, expires_at: now })
  return { code, codeId }
}
function pin(dev: Dev) {
  h.bridge.ctx.devices.pin(
    { id: dev.deviceId, name: 'My phone', pubkey_jwk: dev.publicJwk },
    '2026-01-02T03:04:05.000Z',
  )
}
/** What the relay sends; `signer` and `signedCode` are what the proof is made with (null: no proof at all). */
async function frameFor(
  dev: Dev,
  c: { code: string; codeId: string },
  o: { signer?: Dev | null; signedCode?: string } = {},
) {
  const signer = o.signer === undefined ? dev : o.signer
  return {
    type: 'device.enrolled',
    device: { id: dev.deviceId, name: 'renamed on the way', pubkey_jwk: dev.publicJwk },
    binding: bindingMac(deriveEnrollBind(c.code), dev.deviceId, dev.publicJwk),
    code_id: c.codeId,
    credential_id: 'setup-code',
    ...(signer
      ? {
          proof: {
            nonce,
            sig: await signDeviceProof(signer.privateKey, {
              nonce,
              codeId: o.signedCode ?? c.codeId,
              deviceId: dev.deviceId,
            }),
          },
        }
      : {}),
  }
}
const enroll = async (f: Awaited<ReturnType<typeof frameFor>>) => h.bridge.enrollment.onEnrolled(f as never)
const answers = (dev: Dev) =>
  h.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'device.pinned')
    .map((r) => r.frame as unknown as { device_id: string; ok: boolean; reason?: string; again?: boolean })
    .filter((f) => f.device_id === dev.deviceId)

describe('a paired device signs in again', () => {
  test('the same enrollment delivered again never unpins it', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    const f = await frameFor(dev, newCode())
    await enroll(f)
    await enroll(f)
    expect(answers(dev).map((a) => a.ok)).toEqual([true])
    // an unproven one for a code this Mac does not have is still refused
    await enroll(await frameFor(dev, { code: newEnrollCode(), codeId: '0123456789abcdef' }, { signer: null }))
    expect(answers(dev).at(-1)).toMatchObject({ ok: false, reason: 'code_unknown' })
  })

  test('a code cancelled while a paired device is checked: nothing is sent, so the pin stands (#2144)', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    const c = newCode()
    // Cancel on the Mac right after the pending code was read, while the binding is being checked
    const own = (h.bridge.enrollment as unknown as { files: EnrollFiles }).files
    const read = own.readPending.bind(own)
    let reads = 0
    own.readPending = (id) => {
      const r = read(id)
      if (++reads === 1) files().removeAll(c.codeId)
      return r
    }
    await enroll(await frameFor(dev, c))
    expect(reads).toBe(2)
    expect(answers(dev)).toEqual([])
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeDefined()
    expect(files().readConfirm(c.codeId)).toBeUndefined()
  })

  test('no proof, a proof by another key, or a proof for another code: the owner is asked', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    const other = await createDeviceKey()
    pin(dev)
    for (const o of [{ signer: null }, { signer: other }, { signedCode: '0123456789abcdef' }]) {
      const c = newCode()
      await enroll(await frameFor(dev, c, o))
      expect(files().readConfirm(c.codeId)?.device_id).toBe(dev.deviceId)
    }
    expect(answers(dev)).toEqual([])
  })

  test('a device this Mac never pinned, or holds under another key, is asked about even with a good proof', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    const c = newCode()
    await enroll(await frameFor(dev, c))
    expect(files().readConfirm(c.codeId)?.device_id).toBe(dev.deviceId)
    const held = await createDeviceKey()
    h.bridge.ctx.devices.pin({ id: held.deviceId, name: 'x', pubkey_jwk: dev.publicJwk }, new Date().toISOString())
    const d = newCode()
    await enroll(await frameFor(held, d))
    expect(files().readConfirm(d.codeId)?.device_id).toBe(held.deviceId)
    expect([...answers(dev), ...answers(held)]).toEqual([])
  })

  test('a revoked device is refused, a revoke not yet saved is asked about, and a wrong binding is refused', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    const bad = await frameFor(dev, newCode())
    await enroll({ ...bad, binding: 'B'.repeat(43) })
    expect(answers(dev).at(-1)).toMatchObject({ ok: false, reason: 'bad_binding' })
    h.bridge.ctx.devices.markRevokeUnsaved(dev.deviceId)
    const c = newCode()
    await enroll(await frameFor(dev, c))
    expect(files().readConfirm(c.codeId)).toBeDefined()
    h.bridge.ctx.devices.revoke(dev.deviceId, new Date().toISOString())
    await enroll(await frameFor(dev, newCode()))
    expect(answers(dev).at(-1)).toMatchObject({ ok: false, reason: 'revoked' })
    expect(answers(dev).some((a) => a.ok)).toBe(false)
  })

  test('an unreadable devices.json trusts nobody: the owner is asked', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    writeFileSync(paths(h.home).devicesJson, '{ broken, and longer than before')
    const c = newCode()
    await enroll(await frameFor(dev, c))
    expect(files().readConfirm(c.codeId)).toBeDefined()
    expect(answers(dev)).toEqual([])
  })

  test('a stranger waiting on the same code is refused, and the paired device keeps its place', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    const stranger = await createDeviceKey()
    pin(dev)
    const c = newCode()
    await enroll(await frameFor(stranger, c, { signer: null }))
    await enroll(await frameFor(dev, c))
    expect(answers(stranger)).toMatchObject([{ ok: false, reason: 'code_unknown' }])
    expect(answers(dev)).toMatchObject([{ ok: true, again: true }])
    files().writeAnswer(c.codeId, { yes: true, device_id: stranger.deviceId })
    await h.bridge.enrollment.poll()
    expect(h.bridge.ctx.devices.pinnedKey(stranger.deviceId)).toBeUndefined()
  })

  // The folder may list the codes in any order, so each case runs with the older code sorting first and last.
  for (const olderFirst of [true, false]) {
    const twoCodes = () => {
      const [x, y] = [newCode(), newCode()].sort((p, q) => (p.codeId < q.codeId ? -1 : 1)) as [
        ReturnType<typeof newCode>,
        ReturnType<typeof newCode>,
      ]
      return olderFirst ? { older: x, newer: y } : { older: y, newer: x }
    }
    const askedTwice = async () => {
      const clock = fakeClock(new Date().toISOString())
      h = await startHarness({ clock })
      const dev = await createDeviceKey()
      const c = twoCodes()
      await enroll(await frameFor(dev, c.older, { signer: null }))
      await enroll(await frameFor(dev, c.newer))
      expect(files().awaitingAnswer().sort()).toEqual([c.older.codeId, c.newer.codeId].sort())
      const pass = async (ms: number) => {
        clock.set(clock.now() + ms)
        await h.bridge.enrollment.poll()
      }
      return { dev, ...c, pass }
    }
    const order = `older code ${olderFirst ? 'first' : 'last'}`

    test(`a yes and a no about one device: the no has the last word (${order})`, async () => {
      const t = await askedTwice()
      files().writeAnswer(t.older.codeId, { yes: false, device_id: t.dev.deviceId })
      files().writeAnswer(t.newer.codeId, { yes: true, device_id: t.dev.deviceId })
      await t.pass(0)
      expect(answers(t.dev).at(-1)).toMatchObject({ ok: false, reason: 'declined' })
    })
  }

  test('a revoke that lands while the proof is being checked is never answered with an ok', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    const checking = enroll(await frameFor(dev, newCode()))
    h.bridge.ctx.devices.revoke(dev.deviceId, new Date().toISOString())
    await checking
    expect(answers(dev).some((a) => a.ok)).toBe(false)
  })
})
