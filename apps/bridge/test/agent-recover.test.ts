// A signed agent.recover from the phone ("Restart agent"): the bridge records the result once,
// then hands the request to the Mac app as $TALOS_APP_HOME/agent-request.json. The agent is never involved. Real inbound
// over the FakeRelay; the frames that a real relay would refuse are pushed past it.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
import { onAgentRecover } from '../src/agent-recover.ts'
import { buildGuardConfig, guardDecision } from '../src/guards/rules.ts'
import { macUpdateBeat } from '../src/mac-update.ts'
import * as supervisor from '../src/supervisor/cli.ts'
import { type Harness, sleep, startHarness, tempHome } from './helpers.ts'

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
      expect(supervisor.stopMarkerKind(hh.home)).toBe(action === 'stop' ? 'owner' : 'none')
      if (action === 'stop') {
        await supervisor.applyControl(hh.home, 'stop-session', main)
        expect(supervisor.stopMarkerKind(hh.home)).toBe('owner')
      }
    }
    expect(existsSync(requestFile(hh))).toBe(false)
  })

  const tap = async (hh: Harness, action: string, extra: Record<string, unknown> = {}) => {
    const f = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: newUlid(), action, ...extra })
    hh.relay.sendToBridge(f)
    return hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      timeoutMs: 1500,
    })
  }
  const idle = { stop: async () => {}, start: async () => {} }

  test('a Start sent after an unclaimed Stop replaces it: answered at once, Main ends running (#701)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const path = join(hh.home, supervisor.SUPERVISOR_FILES.control)
    expect((await tap(hh, 'stop')).ok).toBe(true)
    const start = await tap(hh, 'start')
    expect(start.ok).toBe(true)
    expect(start.text).toContain('replaces your earlier request')
    expect(readFileSync(path, 'utf8')).toBe('start\n')
    await supervisor.applyControl(hh.home, supervisor.claimControl(path), idle)
    expect(supervisor.stopMarkerKind(hh.home)).toBe('none')
    expect(existsSync(path)).toBe(false)
  })

  test('Stop, Start, Stop with the supervisor not claiming: the last Stop wins, Main ends stopped (#701 R1-1)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const path = join(hh.home, supervisor.SUPERVISOR_FILES.control)
    // S1 was claimed and is being applied (phase stopping: the supervisor claims nothing more until it ends)
    expect((await tap(hh, 'stop')).ok).toBe(true)
    await supervisor.applyControl(hh.home, supervisor.claimControl(path), idle)
    expect(supervisor.stopMarkerKind(hh.home)).toBe('owner')
    await sleep(5) // timing-ok: the Start must be stamped after the Stop marker
    expect((await tap(hh, 'start')).ok).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('start\n') // waiting behind the claimed Stop
    const s2 = await tap(hh, 'stop')
    expect(s2.ok).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('stop\n') // S2 took the Start's place
    await supervisor.applyControl(hh.home, supervisor.claimControl(path), idle)
    expect(supervisor.stopMarkerKind(hh.home)).toBe('owner')
  })

  test('a signed Start delayed until after a local owner Stop cannot clear that Stop', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    await supervisor.applyControl(hh.home, 'stop', { start: async () => {}, stop: async () => {} })
    const f = await hh.app.sign({
      ...mkFrame('agent.recover'),
      control_id: newUlid(),
      action: 'start',
      ts: new Date(Date.now() - 60_000).toISOString(),
    })
    hh.relay.sendToBridge({ ...f, relay: { seq: 1, received_at: f.ts } })
    const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
    })
    expect(res.ok).toBe(false)
    expect(res.text).toContain('a newer Stop is standing')
    expect(existsSync(join(hh.home, supervisor.SUPERVISOR_FILES.control))).toBe(false)
  })

  // #720: the relay and the bridge both receive the Start after the Stop; only the owner's signed time says it came first.
  const stopNow = (hh: Harness, at = Date.now()) =>
    writeFileSync(join(hh.home, supervisor.SUPERVISOR_FILES.stopped), supervisor.stopMarkerText('stop', new Date(at)))
  const signedAt = (hh: Harness, action: string, at: number) =>
    hh.app.sign({ ...mkFrame('agent.recover', {}, new Date(at).toISOString()), control_id: newUlid(), action })
  const sendStamped = (hh: Harness, f: Record<string, unknown>, receivedAt: number) =>
    hh.relay.sendToBridge({ ...f, relay: { seq: 1, received_at: new Date(receivedAt).toISOString() } } as never)
  /** Delivered by the relay now, stamped `receivedAt`. */
  const deliver = async (hh: Harness, f: Record<string, unknown>, receivedAt = Date.now()) => {
    sendStamped(hh, f, receivedAt)
    return hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
  }
  /** A signed frame that is not a Start, arriving `behindMs` after its own signed time (before it, when negative). */
  const seen = async (hh: Harness, behindMs: number) => {
    const res = await deliver(hh, await signedAt(hh, 'restart', Date.now() - behindMs))
    expect(res.ok).toBe(true)
  }
  const controlOf = (hh: Harness) => join(hh.home, supervisor.SUPERVISOR_FILES.control)

  test('a delayed phone Start cannot clear a later local Stop (#720)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const f = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: newUlid(), action: 'start' })
    await sleep(5) // timing-ok: the Stop must be stamped after the Start was signed
    let starts = 0
    const main = {
      stop: async () => {},
      start: async () => {
        starts++
      },
    }
    await supervisor.applyControl(hh.home, 'stop', main)
    expect(supervisor.stopMarkerKind(hh.home)).toBe('owner')
    const res = await deliver(hh, f)
    await supervisor.applyControl(hh.home, supervisor.claimControl(controlOf(hh)), main)
    expect(starts).toBe(0)
    expect(supervisor.stopMarkerKind(hh.home)).toBe('owner')
    expect(res.ok).toBe(false)
    expect(res.text).toContain('a newer Stop is standing')
    expect(res.text).toContain('wait a minute and press Start again')
    // and doing what it says works
    expect((await deliver(hh, await signedAt(hh, 'start', Date.now()))).ok).toBe(true)
  })

  test('a Start held 20 s on the way to the relay, or after it, loses to a Stop pressed meanwhile (#720)', async () => {
    for (const relayWait of [20_000, 0]) {
      const hh = await up()
      expect(supervisor.takeLock(hh.home)).toBe(true)
      const now = Date.now()
      stopNow(hh, now - 5_000)
      const res = await deliver(hh, await signedAt(hh, 'start', now - 20_000), now - 20_000 + relayWait)
      expect(res.ok).toBe(false)
      expect(existsSync(controlOf(hh))).toBe(false)
      await hh.stop()
    }
  })

  // Every way a Start can be late: how long it was held, where, and what the bridge saw of this phone before.
  // Earlier frames that were themselves held up must not make the phone look slow.
  for (const earlier of [undefined, 0, 25_000, 60_000]) {
    test(`a Start signed before the Stop loses however long and wherever it was held, earlier frame ${earlier ?? 'none'} (#720)`, async () => {
      const hh = await up()
      expect(supervisor.takeLock(hh.home)).toBe(true)
      if (earlier !== undefined) await seen(hh, earlier)
      for (const held of [280_000, 45_000, 30_001, 20_000, 100]) {
        for (const stamp of ['late', 'early', 'none', 'garbage', 'future'] as const) {
          const now = Date.now()
          const signed = now - held
          stopNow(hh, signed + Math.min(held / 2, 35_000))
          const f = await signedAt(hh, 'start', signed)
          if (stamp === 'none' || stamp === 'garbage') {
            // the fake relay always stamps, and the bridge refuses a frame with a bad stamp before this: ask the handler itself
            const raw = { ...f, ...(stamp === 'garbage' ? { relay: { seq: 1, received_at: 'soon' } } : {}) }
            await onAgentRecover(hh.bridge.ctx, f as never, raw, now, () => {})
          } else sendStamped(hh, f, { late: now, early: signed, future: now + 3_600_000 }[stamp])
          const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
          expect({ held, stamp, ok: res.ok }).toEqual({ held, stamp, ok: false })
          expect(res.text).toContain('a newer Stop is standing')
          expect(existsSync(controlOf(hh))).toBe(false)
        }
      }
    })
  }

  test('ordinary drift does not hold up a fresh Start right after a Stop (#720)', async () => {
    for (const lead of [0, 300, 1_500]) {
      const hh = await up()
      expect(supervisor.takeLock(hh.home)).toBe(true)
      stopNow(hh, Date.now() - 500)
      expect((await deliver(hh, await signedAt(hh, 'start', Date.now() + lead))).ok).toBe(true)
      expect(hh.bridge.ctx.store.kvKeys('phone-clock:')).toEqual([])
      await hh.stop()
    }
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

  test('a changed signature cannot stop Main, and the agent request file accepts only restart', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const signed = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: newUlid(), action: 'restart' })
    hh.relay.sendToBridge({ ...signed, action: 'stop' })
    await hh.relay.expectFrame('error', (f) => f.ref === signed.id && f.code === 'sig_invalid')
    expect(existsSync(join(hh.home, supervisor.SUPERVISOR_FILES.control))).toBe(false)
    for (const action of ['start', 'stop'])
      expect(AgentRequestFile.safeParse({ v: 1, control_id: signed.control_id, action, ts: Date.now() }).success).toBe(
        false,
      )
  })

  test('an unsigned or altered one is refused: no file, no result', async () => {
    const hh = await up()
    const control_id = newUlid()
    const signed = await hh.app.sign({ ...mkFrame('agent.recover'), control_id, action: 'restart' })
    hh.relay.sendToBridge({ ...signed, action: 'restore_last_good' }) // changed after signing
    const { osig: _dropped, ...unsigned } = signed
    hh.relay.sendToBridge({ ...unsigned, id: newUlid() }) // never signed
    await sleep(50) // a negative check: give a wrongly accepted frame time to land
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

  test('a replay with the same control_id is refused and the stored result is sent again', async () => {
    const hh = await up()
    const first = await hh.app.sendAgentRecover('restart')
    const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === first.control_id, {
      answerTo: first,
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    rmSync(requestFile(hh))
    const again = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: first.control_id, action: 'restart' })
    hh.relay.sendToBridge(again)
    await sleep(50)
    expect(existsSync(requestFile(hh))).toBe(false) // not written a second time
    const sent = results(hh, first.control_id)
    expect(sent.length).toBeGreaterThanOrEqual(2)
    expect(new Set(sent.map((r) => JSON.stringify([r.ok, r.text]))).size).toBe(1)
    // the first id was already acked: the replay is a new envelope
    const ids = sent.map((r) => (r as unknown as { id: string }).id)
    expect(new Set(ids).size).toBe(ids.length)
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

  test('a valid restart writes the request file once, with mode 0600, and nothing reaches the agent', async () => {
    const hh = await up()
    const enqueued: unknown[] = []
    const orig = hh.bridge.ctx.mod.enqueue.bind(hh.bridge.ctx.mod)
    hh.bridge.ctx.mod.enqueue = (c) => {
      enqueued.push(c)
      return orig(c)
    }
    const f = await hh.app.sendAgentRecover('restart')
    const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    const file = AgentRequestFile.parse(JSON.parse(readFileSync(requestFile(hh), 'utf8')))
    expect(file).toMatchObject({ v: 1, control_id: f.control_id, action: 'restart' })
    expect(Object.keys(JSON.parse(readFileSync(requestFile(hh), 'utf8')))).not.toContain('asked_by') // nothing says who asked
    expect(Math.abs(file.ts - Date.now())).toBeLessThan(60_000)
    expect(statSync(requestFile(hh)).mode & 0o777).toBe(0o600)
    await sleep(50)
    expect(hh.notes).toHaveLength(0)
    expect(enqueued).toHaveLength(0)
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

  test('a write failure sends exactly one result, ok:false, and records it', async () => {
    const hh = await up()
    mkdirSync(requestFile(hh)) // a directory where the file goes: the rename cannot succeed
    const f = await hh.app.sendAgentRecover('restart')
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      direction: 'from_bridge',
    })
    await sleep(50)
    const sent = results(hh, f.control_id)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.ok).toBe(false)
    expect(hh.bridge.ctx.store.kvGet(`arc:${f.control_id}`)).toContain('"ok":false')
  })
})

describe('a restart the Mac app refuses after the bridge said it was sent', () => {
  const refuse = (hh: Harness, control_id: string, detail: string) =>
    writeFileSync(
      join(hh.home, 'main-restart-check.json'),
      JSON.stringify({
        v: 1,
        at: new Date().toISOString(),
        will_return: true,
        reasons: [],
        last: { control_id, at: new Date().toISOString(), outcome: 'refused', detail },
      }),
    )

  test('the phone gets a second result for the same request, saying why nothing restarts', async () => {
    const hh = await up()
    const a = await hh.app.sendAgentRecover('restart')
    const first = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === a.control_id, {
      answerTo: a,
      direction: 'from_bridge',
    })
    expect(first.ok).toBe(true)
    refuse(hh, a.control_id, 'too_soon')
    const second = await hh.relay.expectFrame(
      'agent.recover.result',
      (x) => x.control_id === a.control_id && x.ok === false,
      { direction: 'from_bridge', timeoutMs: 4000 },
    )
    expect(second.text).toContain('less than 2 minutes ago')
    expect(second.id).not.toBe(first.id)
  })
})

describe('a restart tap from before the agent’s last restart', () => {
  const MIN = 60_000
  const iso = (ms: number) => new Date(ms).toISOString()
  const mark = (hh: Harness, v: unknown) => writeFileSync(join(hh.home, 'restart-proof-mark.json'), JSON.stringify(v))
  const check = (hh: Harness, outcome: string, at: string) =>
    writeFileSync(
      join(hh.home, 'main-restart-check.json'),
      JSON.stringify({ v: 1, at, will_return: true, reasons: [], last: { control_id: newUlid(), at, outcome } }),
    )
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

  test('sent before the agent came back from any restart: not run; one sent after is', async () => {
    const hh = await up()
    const now = Date.now()
    check(hh, 'came_back', iso(now - MIN))
    expect(await tap(hh, now - 2 * MIN)).toMatchObject({ ok: false, code: 'control_stale' })
    expect(existsSync(requestFile(hh))).toBe(false)
    expect((await tap(hh, now)).ok).toBe(true)
  })

  test('a restart that was refused or stalled, a time in the future, or a file that does not read holds nothing back', async () => {
    const hh = await up()
    const now = Date.now()
    const says: (() => void)[] = [
      () => check(hh, 'refused', iso(now)),
      () => check(hh, 'stalled', iso(now)),
      () => check(hh, 'came_back', iso(now + 60 * MIN)),
      () => writeFileSync(join(hh.home, 'main-restart-check.json'), '{'),
      () => mark(hh, { v: 1, signed_ms: now + 60 * MIN }),
      () => mark(hh, { v: 2, signed_ms: now }),
      () => mark(hh, 'junk'),
    ]
    for (const say of says) {
      rmSync(requestFile(hh), { force: true })
      say()
      expect((await tap(hh, now - 1_000)).ok).toBe(true)
      expect(existsSync(requestFile(hh))).toBe(true)
    }
  })
})
