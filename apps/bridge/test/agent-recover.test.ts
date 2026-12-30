// A signed agent.recover from the phone ("Restart agent"): the bridge records the result once,
// then hands the request to the Mac app as $TALOS_APP_HOME/agent-request.json. The agent is never involved. Real inbound
// over the FakeRelay; the frames that a real relay would refuse are pushed past it.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AgentRequestFile,
  b64urlDecode,
  createDeviceKey,
  fromUtf8,
  newUlid,
  ownerSignedString,
  signOwnerFrame,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { buildGuardConfig, guardDecision } from '../src/guards/rules.ts'
import { macUpdateBeat } from '../src/mac-update.ts'
import * as supervisor from '../src/supervisor/cli.ts'
import { stopMarkerKind } from '../src/supervisor/control-file.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function up(independentOfMain = true) {
  h = await startHarness({ home: tempHome('ar'), bridge: { independentOfMain } })
  return h
}
const requestFile = (hh: Harness) => join(hh.home, 'agent-request.json')
const results = (hh: Harness, id: unknown) =>
  hh.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'agent.recover.result')
    .map((r) => r.frame as { control_id: string; ok: boolean; text: string })
    .filter((f) => f.control_id === id)

describe('agent.recover at the bridge', () => {
  test('a signed Stop sent directly to Main’s MCP bridge leaves Main running', async () => {
    // The production MCP entry point uses Bridge.create's default hosting mode.
    h = await startHarness({ home: tempHome('ar') })
    expect(supervisor.takeLock(h.home)).toBe(true)
    const f = await h.app.sendAgentRecover('stop')
    const result = await h.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
    })
    expect(result.ok).toBe(false)
    expect(existsSync(join(h.home, supervisor.SUPERVISOR_FILES.control))).toBe(false)
  })

  test('the signed phone Stop holds through an agent stop until the signed Start', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const path = join(hh.home, supervisor.SUPERVISOR_FILES.control)
    const main = { stop: async () => {}, start: async () => {} }
    for (const action of ['stop', 'start']) {
      const f = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: newUlid(), action })
      hh.relay.sendToBridge(f)
      const result = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
        answerTo: f,
      })
      expect(result.ok).toBe(true)
      expect(readFileSync(path, 'utf8')).toBe(`${action}\n`)
      await supervisor.applyControl(hh.home, supervisor.claimControl(path), main)
      expect(stopMarkerKind(hh.home)).toBe(action === 'stop' ? 'owner' : 'none')
      if (action === 'stop') {
        await supervisor.applyControl(hh.home, 'stop-session', main)
        expect(stopMarkerKind(hh.home)).toBe('owner')
      }
    }
    expect(existsSync(requestFile(hh))).toBe(false)
  })

  const signedAt = (hh: Harness, action: string, at: number) =>
    hh.app.sign({ ...mkFrame('agent.recover', {}, new Date(at).toISOString()), control_id: newUlid(), action })
  const sendStamped = (hh: Harness, f: Record<string, unknown>, receivedAt: number) =>
    hh.relay.sendToBridge({ ...f, relay: { seq: 1, received_at: new Date(receivedAt).toISOString() } } as never)
  /** Delivered by the relay now, stamped `receivedAt`. */
  const deliver = async (hh: Harness, f: Record<string, unknown>, receivedAt = Date.now()) => {
    sendStamped(hh, f, receivedAt)
    return hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
  }
  const controlOf = (hh: Harness) => join(hh.home, supervisor.SUPERVISOR_FILES.control)

  test('a delayed phone Start cannot clear a later local Stop (#720)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const f = await signedAt(hh, 'start', Date.now() - 50)
    let starts = 0
    const main = {
      stop: async () => {},
      start: async () => {
        starts++
      },
    }
    await supervisor.applyControl(hh.home, 'stop', main)
    expect(stopMarkerKind(hh.home)).toBe('owner')
    const res = await deliver(hh, f)
    await supervisor.applyControl(hh.home, supervisor.claimControl(controlOf(hh)), main)
    expect(starts).toBe(0)
    expect(stopMarkerKind(hh.home)).toBe('owner')
    expect(res.ok).toBe(false)
    expect((await deliver(hh, await signedAt(hh, 'start', Date.now()))).ok).toBe(true)
  })

  test('a session tool and a device outside enrollment cannot submit owner controls', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const other = await createDeviceKey()
    for (const action of ['start', 'stop']) {
      const f = await signOwnerFrame(
        { ...mkFrame('agent.recover'), control_id: newUlid(), action, device_id: other.deviceId },
        other.privateKey,
      )
      hh.relay.sendToBridge(f)
      await hh.relay.expectFrame('error', (err) => err.ref === f.id && err.code === 'device_not_pinned')
      expect((await hh.bridge.callTool('restart_main', { action })).isError).toBe(true)
      expect(existsSync(join(hh.home, supervisor.SUPERVISOR_FILES.control))).toBe(false)
    }
  })

  test('an unsigned or altered one is refused: no file, no result', async () => {
    const hh = await up()
    const control_id = newUlid()
    const signed = await hh.app.sign({ ...mkFrame('agent.recover'), control_id, action: 'restart' })
    hh.relay.sendToBridge({ ...signed, action: 'restore_last_good' }) // changed after signing
    const { osig: _dropped, ...unsigned } = signed
    const id = newUlid()
    hh.relay.sendToBridge({ ...unsigned, id })
    for (const ref of [signed.id, id]) await hh.relay.expectFrame('error', (err) => err.ref === ref)
    expect(existsSync(requestFile(hh))).toBe(false)
    expect(results(hh, control_id)).toHaveLength(0)
  })

  test('Update Mac goes to the Mac app with the owner’s proof, and the Mac’s no reaches the phone (#1672)', async () => {
    const hh = await up()
    const folder = join(hh.home, 'auto-update')
    mkdirSync(folder, { recursive: true })
    const control_id = newUlid()
    const extra = { control_id, action: 'update_mac', update_version: '1.5.0' }
    const f = await hh.app.sign({ ...mkFrame('agent.recover'), ...extra })
    hh.relay.sendToBridge(f)
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === control_id && x.ok)
    const file = JSON.parse(readFileSync(join(folder, 'phone-request.json'), 'utf8'))
    expect(file).toMatchObject({ v: 1, control_id, action: 'update_mac', proof: { osig: f.osig } })
    expect(existsSync(requestFile(hh))).toBe(false)
    const mac = { installed: '1.4.0', state: 'ready', version: '1.5.0' }
    const asked = { control_id, outcome: 'failed_before' }
    writeFileSync(join(folder, 'phone-status.json'), JSON.stringify({ v: 1, at: Date.now(), ...mac, asked }))
    const no = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === control_id && !x.ok)
    expect(no.text).toContain('can only be installed there')
    expect(macUpdateBeat(hh.home, Date.now())).toEqual(mac as never)
    // an app that stopped writing offers nothing
    expect(macUpdateBeat(hh.home, Date.now() + 200_000)).toEqual({ installed: '1.4.0', state: 'none' })
  })

  test('replaying a restart interrupted after publication reports uncertainty without writing it again', async () => {
    const hh = await up()
    const store = hh.bridge.ctx.store
    const first = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: newUlid(), action: 'restart' })
    const storeResult = store.kvSet.bind(store)
    const { promise: interrupted, resolve } = Promise.withResolvers<void>()
    store.kvSet = (key, value) => {
      if (key === `arc:${first.control_id}` && value.includes('"ok":true')) {
        resolve()
        throw new Error('result could not be recorded')
      }
      storeResult(key, value)
    }
    hh.relay.sendToBridge(first)
    await interrupted
    store.kvSet = storeResult
    expect(AgentRequestFile.parse(JSON.parse(readFileSync(requestFile(hh), 'utf8'))).control_id).toBe(first.control_id)
    rmSync(requestFile(hh)) // the Mac app could already have taken the first request

    hh.relay.sendToBridge(first)
    const result = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === first.control_id, {
      direction: 'from_bridge',
    })
    expect(existsSync(requestFile(hh))).toBe(false)
    expect(result.ok).toBe(false)
    expect(result.text).toContain('could not confirm')

    const next = await hh.app.sendAgentRecover('restart')
    const nextResult = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === next.control_id, {
      answerTo: next,
      direction: 'from_bridge',
    })
    expect(nextResult.ok).toBe(true)
  })

  test("the phone's request carries the owner's proof: the exact bytes Inbound verified, checked by the same verifier", async () => {
    const hh = await up()
    // an old app's stepup_token and the relay's own stamp ride along; neither is signed, so the proof must leave both out
    const f = await hh.app.sendAgentRecover('restart', { stepup_token: 'old-app-token' })
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      direction: 'from_bridge',
    })
    const raw = JSON.parse(readFileSync(requestFile(hh), 'utf8'))
    const file = AgentRequestFile.parse(raw)
    const proof = file.proof
    if (!proof) throw new Error('no proof written')
    expect(Object.keys(raw.proof).sort()).toEqual(['device_id', 'osig', 'signed_b64url'])
    expect(proof.device_id).toBe(f.device_id)
    expect(proof.osig).toBe(f.osig)
    const signed = fromUtf8(b64urlDecode(proof.signed_b64url))
    expect(signed).toBe(ownerSignedString(f as Record<string, unknown>))
    // the frame, rebuilt from the signed bytes and the signature, passes the bridge's own owner check (inbound.ts verifyOwner)
    const back = { ...JSON.parse(signed), osig: proof.osig } as Record<string, unknown>
    expect(back).toMatchObject({ type: 'agent.recover', action: 'restart', control_id: file.control_id })
    expect(back.stepup_token).toBeUndefined()
    const jwk = hh.bridge.ctx.devices.pinnedKey(proof.device_id)
    if (!jwk) throw new Error('the test phone is not pinned')
    expect(await verifyOwnerFrame(back, jwk)).toBe(true)
    // control: one byte changed in what was signed, and the same verifier says no
    expect(await verifyOwnerFrame({ ...back, action: 'restarT' }, jwk)).toBe(false)
    // a real one is small: far under the Mac's 4 KB cap (AgentRequest.maxBytes)
    expect(readFileSync(requestFile(hh)).length).toBeLessThan(1024)
  })

  test('the K2 guard denies an agent Write, Edit and shell write to agent-request.json (the bridge write still works)', async () => {
    const hh = await up()
    const cfg = buildGuardConfig({
      home: hh.home,
      checkout: join(hh.home, 'checkout'),
      claudeHome: join(hh.home, 'claude'),
      userHome: join(hh.home, 'user'),
    })
    const target = requestFile(hh)
    for (const tool_name of ['Write', 'Edit', 'MultiEdit'])
      expect(guardDecision({ tool_name, tool_input: { file_path: target } }, cfg)?.deny).toContain('agent-request.json')
    expect(guardDecision({ tool_name: 'Bash', tool_input: { command: `echo '{}' > ${target}` } }, cfg)).toBeDefined()
    expect(
      guardDecision({ tool_name: 'Bash', tool_input: { command: `cd ${hh.home} && rm agent-request.json` } }, cfg),
    ).toBeDefined()
    // and the bridge's own write, which does not go through the guard, lands
    const f = await hh.app.sendAgentRecover('restart')
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      direction: 'from_bridge',
    })
    expect(existsSync(target)).toBe(true)
  })
})

describe('a restart tap from before the agent’s last restart', () => {
  const MIN = 60_000
  const iso = (ms: number) => new Date(ms).toISOString()
  const mark = (hh: Harness, v: unknown) => writeFileSync(join(hh.home, 'restart-proof-mark.json'), JSON.stringify(v))
  const tap = async (hh: Harness, ts: number) => {
    const f = await hh.app.sign({ ...mkFrame('agent.recover'), ts: iso(ts), control_id: newUlid(), action: 'restart' })
    hh.relay.sendToBridge(f)
    return hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
  }

  test('older than, or the same as, the newest tap that restarted it: not run, and the phone is told', async () => {
    const hh = await up()
    const now = Date.now()
    mark(hh, { v: 1, signed_ms: now - MIN })
    for (const ts of [now - 4 * MIN, now - MIN - 1, now - MIN]) {
      const res = await tap(hh, ts)
      expect(res).toMatchObject({ ok: false, code: 'control_stale' })
      expect(res.text).toContain('already restarted')
      expect(existsSync(requestFile(hh))).toBe(false)
    }
    expect((await tap(hh, now)).ok).toBe(true)
    expect(existsSync(requestFile(hh))).toBe(true)
  })
})
