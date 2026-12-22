// A signed agent.recover from the phone ("Restart agent"): the bridge records the result once,
// then hands the request to the Mac app as $TALOS_APP_HOME/agent-request.json. The agent is never involved. Real inbound
// over the FakeRelay; the frames that a real relay would refuse are pushed past it.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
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
import { mkFrame, t } from '@talos-app/testkit'
import { onAgentRecover } from '../src/agent-recover.ts'
import { loadFlock } from '../src/app-managed.ts'
import { buildGuardConfig, guardDecision } from '../src/guards/rules.ts'
import { BridgeStopping } from '../src/stopping.ts'
import * as supervisor from '../src/supervisor/cli.ts'
import { replaceControl } from '../src/supervisor/control-file.ts'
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
    const result = await h.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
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
      const result = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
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
    return hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, { timeoutMs: 1500 })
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

  test('agent.recover never waits for the slot: a busy lock is answered at once and the next frame is not held up (#701 R1-2)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const flock = await loadFlock()
    const fd = openSync(hh.home, constants.O_RDONLY | constants.O_DIRECTORY)
    try {
      expect(flock?.(fd, 2 | 4)).toBe(0) // a CLI writer sitting in its claim wait
      // each tap's answer must arrive inside expectFrame's 1.5 s: the first fix's 5 s poll cannot
      const first = await tap(hh, 'stop')
      const second = await tap(hh, 'stop')
      expect(first.ok).toBe(false)
      expect(second.ok).toBe(false)
      expect(first.text).toContain('pending')
    } finally {
      flock?.(fd, 8)
      closeSync(fd)
    }
  })

  test('a claim and a replace racing: the claimed word is never replaced, the new word waits for the next claim', async () => {
    const hh = await up()
    const path = join(hh.home, supervisor.SUPERVISOR_FILES.control)
    for (let i = 0; i < 40; i++) {
      expect(await replaceControl(hh.home, 'stop', Date.now())).toMatch(/queued|replaced/)
      const [claimed, outcome] = await Promise.all([
        Promise.resolve().then(() => supervisor.claimControl(path)),
        replaceControl(hh.home, 'start', Date.now()),
      ])
      // either the claim got the Stop (then Start waits in the slot) or the Start replaced it (the claim reads Start)
      if (claimed === 'stop') expect(readFileSync(path, 'utf8')).toBe('start\n')
      else {
        expect(claimed).toBe('start')
        expect(outcome).toBe('replaced')
        expect(existsSync(path)).toBe(false)
      }
      rmSync(path, { force: true })
    }
  })

  test('a bridge that began closing publishes nothing, and the reservation is given back (#701 R1-3, R2-2)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const path = join(hh.home, supervisor.SUPERVISOR_FILES.control)
    const ctx = hh.bridge.ctx
    const before = String(Date.now() - 60_000)
    ctx.store.kvSet('main-control:last-ts', before)
    const g = await hh.app.sign({
      ...mkFrame('agent.recover'),
      control_id: newUlid(),
      action: 'stop',
      ts: new Date().toISOString(),
    })
    // closing flips as the reservation is written, so the throw comes from the check under the lock, after the reservation
    const write = ctx.store.kvSet.bind(ctx.store)
    ctx.store.kvSet = (k, value) => {
      write(k, value)
      if (k === 'main-control:last-ts' && value !== before) ctx.closing = true
    }
    let threw: unknown
    try {
      await onAgentRecover(ctx, g as never, g as never, Date.now(), () => {}).catch((e) => {
        threw = e
      })
    } finally {
      ctx.store.kvSet = write
      ctx.closing = false
    }
    expect(threw).toBeInstanceOf(BridgeStopping)
    expect(existsSync(path)).toBe(false)
    expect(ctx.store.kvGet(`arc:${g.control_id}`)).toBeUndefined()
    expect(ctx.store.kvGet('main-control:last-ts')).toBe(before)
  })

  test('a relay clock behind by 10 s does not make a Start look older than the Stop before it (#701 R2-1)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const path = join(hh.home, supervisor.SUPERVISOR_FILES.control)
    // a Stop was claimed 1 s ago
    writeFileSync(
      join(hh.home, supervisor.SUPERVISOR_FILES.stopped),
      supervisor.stopMarkerText('stop', new Date(Date.now() - 1000)),
    )
    const f = await hh.app.sign({
      ...mkFrame('agent.recover'),
      control_id: newUlid(),
      action: 'start',
      ts: new Date().toISOString(),
    })
    hh.relay.sendToBridge({
      ...f,
      relay: { seq: 1, received_at: new Date(Date.now() - 10_000).toISOString() },
    } as never)
    const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      timeoutMs: 1500,
    })
    expect(res.ok).toBe(true)
    expect(supervisor.claimControl(path)).toBe('start')
  })

  test('a Stop is stamped at the bridge’s receipt and the marker at claim time: the relay’s unsigned received_at never backdates either (#701 R1-5)', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const path = join(hh.home, supervisor.SUPERVISOR_FILES.control)
    const before = Date.now()
    const lagging = new Date(before - 120_000).toISOString()
    const f = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: newUlid(), action: 'stop' })
    hh.relay.sendToBridge({ ...f, relay: { seq: 1, received_at: lagging } } as never)
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, { timeoutMs: 1500 })
    expect(statSync(path).mtimeMs).toBeGreaterThanOrEqual(before - 1)
    await supervisor.applyControl(hh.home, supervisor.claimControl(path), idle)
    expect(
      Date.parse(readFileSync(join(hh.home, supervisor.SUPERVISOR_FILES.stopped), 'utf8').split('\n')[0] ?? ''),
    ).toBeGreaterThanOrEqual(before - 1)
  })

  test('a slow phone can start Main after an earlier local Stop', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    await supervisor.applyControl(hh.home, 'stop', { start: async () => {}, stop: async () => {} })
    const f = await hh.app.sign({
      ...mkFrame('agent.recover'),
      control_id: newUlid(),
      action: 'start',
      ts: new Date(Date.now() - 60_000).toISOString(),
    })
    hh.relay.sendToBridge(f)
    const result = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
    expect(result.ok).toBe(true)
    expect(supervisor.claimControl(join(hh.home, supervisor.SUPERVISOR_FILES.control))).toBe('start')
  })

  test('an interrupted control publication reports uncertainty on replay without publishing twice', async () => {
    const hh = await up()
    expect(supervisor.takeLock(hh.home)).toBe(true)
    const f = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: newUlid(), action: 'stop' })
    const store = hh.bridge.ctx.store
    const controlKey = `arc:${f.control_id}`
    const write = store.kvSet.bind(store)
    let pending: string | undefined
    store.kvSet = (k, value) => {
      if (k === controlKey && value.startsWith('{')) pending = store.kvGet(k) ?? undefined
      return write(k, value)
    }
    hh.relay.sendToBridge(f)
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id && x.ok)
    expect(supervisor.claimControl(join(hh.home, supervisor.SUPERVISOR_FILES.control))).toBe('stop')
    // Restore the state immediately before the bridge saved its answer.
    if (!pending) throw new Error('control was published without a pending record')
    write(controlKey, pending)
    const retry = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: f.control_id, action: 'stop' })
    hh.relay.sendToBridge(retry)
    const result = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id && !x.ok)
    expect(result.ok).toBe(false)
    expect(result.text).toContain('could not confirm')
    expect(existsSync(join(hh.home, supervisor.SUPERVISOR_FILES.control))).toBe(false)
    expect(JSON.parse(store.kvGet(`arc:${f.control_id}`) ?? 'null')).toMatchObject({ ok: false, text: result.text })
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
    const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id)
    expect(res.ok).toBe(false)
    expect(res.text).toContain('a newer Stop is standing')
    expect(existsSync(join(hh.home, supervisor.SUPERVISOR_FILES.control))).toBe(false)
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
      await hh.relay.expectFrame('error', (err) => err.ref === f.id && err.code === 'sig_invalid')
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
    await sleep(t(300)) // a negative check: give a wrongly accepted frame time to land
    expect(existsSync(requestFile(hh))).toBe(false)
    expect(results(hh, control_id)).toHaveLength(0)
  })

  test('a replay with the same control_id is refused and the stored result is sent again', async () => {
    const hh = await up()
    const first = await hh.app.sendAgentRecover('restart')
    const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === first.control_id, {
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    rmSync(requestFile(hh))
    const again = await hh.app.sign({ ...mkFrame('agent.recover'), control_id: first.control_id, action: 'restart' })
    hh.relay.sendToBridge(again)
    await sleep(400)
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
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    const file = AgentRequestFile.parse(JSON.parse(readFileSync(requestFile(hh), 'utf8')))
    expect(file).toMatchObject({ v: 1, control_id: f.control_id, action: 'restart' })
    expect(Object.keys(JSON.parse(readFileSync(requestFile(hh), 'utf8')))).not.toContain('asked_by') // nothing says who asked
    expect(Math.abs(file.ts - Date.now())).toBeLessThan(60_000)
    expect(statSync(requestFile(hh)).mode & 0o777).toBe(0o600)
    await sleep(200)
    expect(hh.notes).toHaveLength(0)
    expect(enqueued).toHaveLength(0)
  })

  test('a signed restore_last_good from an old app gets a plain refusal, writes no file and is not queued', async () => {
    const hh = await up()
    const signed = await hh.app.sign({
      ...mkFrame('agent.recover'),
      control_id: newUlid(),
      action: 'restore_last_good',
    })
    hh.relay.sendToBridge(signed) // past the relay, which already refuses it
    const res = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === signed.control_id, {
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(false)
    expect(res.text).toContain('needs the Mac now')
    await sleep(200)
    expect(existsSync(requestFile(hh))).toBe(false)
    expect(results(hh, signed.control_id)).toHaveLength(1)
  })

  test("the phone's request carries the owner's proof: the exact bytes Inbound verified, checked by the same verifier", async () => {
    const hh = await up()
    // an old app's stepup_token and the relay's own stamp ride along; neither is signed, so the proof must leave both out
    const f = await hh.app.sendAgentRecover('restart', { stepup_token: 'old-app-token' })
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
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
      direction: 'from_bridge',
    })
    expect(existsSync(target)).toBe(true)
  })

  test('a write failure sends exactly one result, ok:false, and records it', async () => {
    const hh = await up()
    mkdirSync(requestFile(hh)) // a directory where the file goes: the rename cannot succeed
    const f = await hh.app.sendAgentRecover('restart')
    await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    await sleep(400)
    const sent = results(hh, f.control_id)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.ok).toBe(false)
    expect(hh.bridge.ctx.store.kvGet(`arc:${f.control_id}`)).toContain('"ok":false')
  })

  // The bridge only knows the file was written. The Mac app may still refuse (the owner stopped the agent there, a phone restart in the
  // last 2 minutes) or not be running at all, and no answer comes back, so the text must not promise a restart, a time or a menu line.
  test('the success text is honest: sent to the Mac, which decides; no promise it will restart', async () => {
    const hh = await up()
    const a = await hh.app.sendAgentRecover('restart')
    const ra = await hh.relay.expectFrame('agent.recover.result', (x) => x.control_id === a.control_id, {
      direction: 'from_bridge',
    })
    expect(ra.text).toBe(
      'Sent to your Mac, where the Talos app decides. It skips the restart if you stopped the agent there, or did a phone restart in the last 2 minutes. Nothing happens if the app is not running.',
    )
    expect(ra.text.length).toBeLessThan(210)
    expect(ra.text).not.toMatch(/will restart|within|seconds|menu/i) // no time, and no line on the Mac to look for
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
