// A device this Mac already pinned uses a new setup code. When it proves its key nobody is asked and the pin stands; with
// anything missing or wrong the owner is asked, as for a new device.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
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
  signDeviceProof,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { SIGNED_IN_AGAIN_TEXT } from '../src/enroll-cli.ts'
import { EnrollFiles } from '../src/enroll-files.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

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
  test('it proves its key: ok at once, nothing is asked, the pin is untouched, and the owner and agent are told', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    const before = readFileSync(paths(h.home).devicesJson, 'utf8')
    const c = newCode()
    h.relay.sendToBridge(await frameFor(dev, c))
    const ok = await h.relay.expectFrame('device.pinned', (f) => f.device_id === dev.deviceId, {
      direction: 'from_bridge',
    })
    expect(ok).toMatchObject({ ok: true, again: true })
    expect(files().readPending(c.codeId)).toBeUndefined()
    expect(files().readConfirm(c.codeId)).toBeUndefined()
    expect(readFileSync(paths(h.home).devicesJson, 'utf8')).toBe(before)
    const sys = await h.relay.expectFrame('reply', (f) => f.message.author === 'system', { direction: 'from_bridge' })
    expect(sys.message.text).toStartWith('"My phone" signed in again with a new setup code, ')
    expect(sys.message.text).toEndWith(" If this wasn't you, remove it in Settings under Account & devices.")
    await h.waitNotes(1)
    expect(h.notes[0]?.content).toStartWith(
      `A paired device signed in again with a new setup code (${fingerprintWords(dev.deviceId).join(' ')}), device-supplied name (untrusted text): "My phone", `,
    )
  })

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

  test('an older open question about the same device is withdrawn, so its timeout cannot unpin it', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    const dev = await createDeviceKey()
    pin(dev)
    const a = newCode()
    await enroll(await frameFor(dev, a, { signer: null }))
    expect(files().readConfirm(a.codeId)).toBeDefined()
    await enroll(await frameFor(dev, newCode()))
    clock.set(clock.now() + 11 * 60_000)
    await h.bridge.enrollment.poll()
    expect(answers(dev).map((x) => x.ok)).toEqual([true])
  })

  test('a no the owner already gave is acted on, not dropped', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    const a = newCode()
    await enroll(await frameFor(dev, a, { signer: null }))
    files().writeAnswer(a.codeId, { yes: false, device_id: dev.deviceId })
    await enroll(await frameFor(dev, newCode()))
    await h.bridge.enrollment.poll()
    expect(answers(dev)).toMatchObject([{ ok: false, reason: 'declined' }])
  })

  test('a question closed or replaced is not a no: a paired device is sent nothing, a new one that the code is gone', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    const stranger = await createDeviceKey()
    pin(dev)
    for (const d of [dev, stranger]) {
      const c = newCode()
      await enroll(await frameFor(d, c, { signer: null }))
      files().cancel(c.codeId)
      await h.bridge.enrollment.poll()
    }
    // a cancelled file never pins, whatever else it says
    const c = newCode()
    await enroll(await frameFor(stranger, c, { signer: null }))
    files().writeAnswer(c.codeId, { yes: true, device_id: stranger.deviceId, cancelled: true })
    await h.bridge.enrollment.poll()
    expect(files().codeIds()).toEqual([])
    expect(answers(dev)).toEqual([])
    expect(h.bridge.ctx.devices.pinnedKey(dev.deviceId)).toBeDefined()
    expect(answers(stranger).map((a) => [a.ok, a.reason])).toEqual([
      [false, 'code_unknown'],
      [false, 'code_unknown'],
    ])
    expect(h.bridge.ctx.devices.pinnedKey(stranger.deviceId)).toBeUndefined()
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

    for (const said of ['older', 'newer'] as const)
      test(`a yes on the ${said} code closes the other question about that device (${order})`, async () => {
        const t = await askedTwice()
        const other = said === 'older' ? t.newer : t.older
        files().writeAnswer(t[said].codeId, { yes: true, device_id: t.dev.deviceId })
        await t.pass(0)
        expect(files().codeIds()).toEqual([])
        expect(files().readAgain(other.codeId)?.device_id).toBe(t.dev.deviceId) // a terminal still waiting says so
        await t.pass(11 * 60_000)
        expect(answers(t.dev).map((a) => a.ok)).toEqual([true])
        expect(h.bridge.ctx.devices.pinnedKey(t.dev.deviceId)).toBeDefined()
      })

    test(`a yes found together with a question that ran out: only the yes is sent (${order})`, async () => {
      const t = await askedTwice()
      files().writeAnswer(t.newer.codeId, { yes: true, device_id: t.dev.deviceId })
      await t.pass(11 * 60_000) // the Mac was asleep
      expect(answers(t.dev).map((a) => a.ok)).toEqual([true])
    })

    test(`an answer that names another device says nothing about this one (${order})`, async () => {
      const t = await askedTwice()
      files().writeAnswer(t.newer.codeId, { yes: true, device_id: t.dev.deviceId })
      files().writeAnswer(t.older.codeId, { yes: true, device_id: (await createDeviceKey()).deviceId })
      await t.pass(0)
      expect(answers(t.dev).map((a) => a.ok)).toEqual([true])
    })

    test(`a yes and a no about one device: the no has the last word (${order})`, async () => {
      const t = await askedTwice()
      files().writeAnswer(t.older.codeId, { yes: false, device_id: t.dev.deviceId })
      files().writeAnswer(t.newer.codeId, { yes: true, device_id: t.dev.deviceId })
      await t.pass(0)
      expect(answers(t.dev).at(-1)).toMatchObject({ ok: false, reason: 'declined' })
    })
  }

  test('a yes closes only questions about that device, and a yes that pins nothing closes none', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    const dev = await createDeviceKey()
    const stranger = await createDeviceKey()
    const [a, b, s] = [newCode(), newCode(), newCode()]
    await enroll(await frameFor(stranger, s, { signer: null }))
    await enroll(await frameFor(dev, a, { signer: null }))
    await enroll(await frameFor(dev, b))
    h.bridge.ctx.devices.revoke(dev.deviceId, new Date().toISOString())
    files().writeAnswer(a.codeId, { yes: true, device_id: dev.deviceId })
    await h.bridge.enrollment.poll()
    expect(answers(dev)).toMatchObject([{ ok: false, reason: 'revoked' }])
    expect(files().awaitingAnswer().sort()).toEqual([b.codeId, s.codeId].sort())
    clock.set(clock.now() + 11 * 60_000)
    await h.bridge.enrollment.poll()
    expect(answers(stranger)).toMatchObject([{ ok: false, reason: 'declined' }])
    expect(answers(dev).some((x) => x.ok)).toBe(false)
  })

  test('a yes that pins the device while its newer code is still being checked leaves no question open', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    const dev = await createDeviceKey()
    const c = newCode()
    const checking = enroll(await frameFor(dev, c)) // runs up to its first await: the device is not pinned yet
    pin(dev) // what poll() does on a yes to an older code
    await checking
    expect(files().awaitingAnswer()).toEqual([])
    clock.set(clock.now() + 11 * 60_000)
    await h.bridge.enrollment.poll()
    expect(answers(dev)).toMatchObject([{ ok: true, again: true }])
  })

  test('a revoke that lands while the proof is being checked is never answered with an ok', async () => {
    h = await startHarness()
    const dev = await createDeviceKey()
    pin(dev)
    const checking = enroll(await frameFor(dev, newCode()))
    h.bridge.ctx.devices.revoke(dev.deviceId, new Date().toISOString())
    await checking
    expect(answers(dev).some((a) => a.ok)).toBe(false)
  })

  for (const json of [false, true])
    test(
      `enroll${json ? ' --json' : ''} says it signed in again, asks nothing and ends well`,
      async () => {
        h = await startHarness()
        const dev = await createDeviceKey()
        pin(dev)
        const out: string[] = []
        const prompts: string[] = []
        const io = {
          out: (l: string) => out.push(l),
          err: (l: string) => out.push(l),
          emit: (l: string) => out.push(l),
          prompt: async (q: string) => {
            prompts.push(q)
            return 'n'
          },
          sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 20))),
          now: () => Date.now(),
        }
        const done = runCli(['enroll', ...(json ? ['--json'] : [])], io, {
          TALOS_APP_HOME: h.home,
          TALOS_APP_RELAY_URL: h.relay.httpUrl,
        })
        await waitFor(() => out.some((l) => l.includes('/enroll#')), 3000, 'the link')
        const codeId = files().codeIds()[0] as string
        const code = files().readPending(codeId)?.code as string
        h.relay.sendToBridge(await frameFor(dev, { code, codeId }))
        expect(await done).toBe(0)
        expect(prompts).toEqual([])
        if (json)
          expect(JSON.parse(out.at(-1) as string)).toEqual({ event: 'pinned', device_id: dev.deviceId, again: true })
        else expect(out.at(-1)).toBe(SIGNED_IN_AGAIN_TEXT)
      },
      t(15_000),
    )
})
