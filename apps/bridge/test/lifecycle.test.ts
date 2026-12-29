import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { b64urlDecode, bridgeKeyId, parseBridgeAuthHeader, verifyRotation } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { BRIDGE_ENTRY, type PidRecord, takeOver } from '../src/lifecycle.ts'
import { nullLogger } from '../src/log.ts'
import { advanceSteps, type Harness, sleep, startHarness, tempHome, waitFor } from './helpers.ts'

// Its waits (waitFor, advanceSteps) are longer than bun's 5 s on a loaded machine.
setDefaultTimeout(t(40_000))

let h: Harness
afterEach(async () => h?.stop())

const cliIO = () => {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => 'n',
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
      now: () => Date.now(),
    },
  }
}

describe('reconnect', () => {
  // #2222: the relay may have been put back to a backup from before the removal, where the lost phone is still signed in
  test(
    'nothing goes to the relay before it has taken every removal again, at each connect',
    async () => {
      const lost = 'd_cccccccccccccccccccc'
      let taking = false
      h = await startHarness({
        startBridge: false,
        bridge: {
          random: () => -1.9, // redials after 40 ms, not a second
          fetchFn: async (url, init) =>
            url.includes('/revoke') && !taking ? new Response('{}', { status: 503 }) : fetch(url, init),
        },
      })
      const { ctx } = h.bridge
      ctx.devices.revoke(lost, new Date().toISOString())
      const seen = () => h.relay.frames.filter((r) => r.direction === 'from_bridge').length
      const taken = () => h.relay.http.filter((r) => r.path === `/bridge/devices/${lost}/revoke`).length
      h.bridge.start()
      await h.bridge.callTool('reply', { thread_id: 'general', text: 'private' })
      expect(ctx.store.outboxCount()).toBeGreaterThan(0)
      await sleep(t(300)) // past the first redials
      expect([seen(), h.relay.http.filter((r) => r.path === '/bridge/post').length]).toEqual([0, 0])
      taking = true
      await waitFor(() => h.bridge.client?.connected === true && ctx.store.outboxCount() === 0, t(15_000))
      expect(taken()).toBe(1)
      h.relay.dropBridge()
      await waitFor(() => taken() === 2 && h.bridge.client?.connected === true, t(15_000))
    },
    t(100_000),
  )

  test('with the socket and the HTTP path both down, the reply is queued and the outbox resends it after reconnect', async () => {
    const clock = fakeClock(new Date().toISOString())
    // Only the signed POST of a frame fails; everything else the bridge asks the relay over HTTP still works.
    const fetchFn = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      String(input).includes('/bridge/post')
        ? Promise.reject(new Error('network is down'))
        : fetch(input, init)) as typeof fetch
    h = await startHarness({ clock, bridge: { random: () => 0.5, fetchFn } })
    h.relay.dropBridge()
    await waitFor(() => h.bridge.client?.connected === false, 4000, 'the bridge to notice the dropped socket')
    const res = await h.bridge.callTool('reply', { thread_id: 'general', text: 'queued while everything was down' })
    expect(res.content[0]?.text).toMatch(/^queued/)
    expect(h.bridge.ctx.store.outboxCount()).toBeGreaterThan(0)
    // Reconnect. HTTP posting never works in this test, so only the outbox resend can deliver the reply.
    await advanceSteps(clock, 1100, 100)
    await waitFor(() => h.relay.bridgeConnected, 3000, 'reconnect')
    await h.relay.expectFrame('reply', (f) => f.message.text === 'queued while everything was down', {
      direction: 'from_bridge',
    })
    await waitFor(() => h.bridge.ctx.store.outboxCount() === 0, 4000, 'the resent reply acked')
    expect(h.relay.http.some((r) => r.path === '/bridge/post')).toBe(false)
  })
})

describe('single bridge (PID file)', () => {
  const rec: PidRecord = { pid: 4242, started_at: 'Wed Oct 28 18:04:37 2026', instance: 'abcdef0123456789' }

  test('takeOver sends SIGTERM to a matching bridge and to nothing else', async () => {
    const home = tempHome()
    const p = paths(home)
    writeFileSync(p.pid, JSON.stringify(rec))
    const killed: Array<[number, string]> = []
    const matching = await takeOver(p, nullLogger, {
      ps: () => ({ lstart: rec.started_at, command: `bun run /x/${BRIDGE_ENTRY}` }),
      kill: (pid, sig) => killed.push([pid, sig]),
      alive: () => false,
      sleep: async () => {},
      selfPid: 1,
    })
    expect(matching).toBe('stopped')
    expect(killed).toEqual([[4242, 'SIGTERM']])
    killed.length = 0
    for (const ps of [
      () => ({ lstart: 'Thu Oct 29 09:00:00 2026', command: `bun run /x/${BRIDGE_ENTRY}` }),
      () => ({ lstart: rec.started_at, command: 'vim notes.txt' }),
      () => undefined,
    ]) {
      expect(await takeOver(p, nullLogger, { ps, kill: (pid, sig) => killed.push([pid, sig]), selfPid: 1 })).toBe(
        'left_alone',
      )
    }
    expect(killed).toEqual([])
  })
})

describe('key rotation', () => {
  test('rotate POSTs /bridge/rotate signed by the OLD key, swaps bridge.key atomically, keeps .prev, and the live bridge reconnects with the new key without a 4409', async () => {
    h = await startHarness({ relay: { bridgeAuth: 'off' } })
    const p = paths(h.home)
    const oldKey = JSON.parse(readFileSync(p.bridgeKey, 'utf8'))
    const { out, err, io } = cliIO()
    const code = await runCli(['rotate'], io, { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl })
    expect(err).toEqual([])
    expect(code).toBe(0)
    expect(out.join('\n')).toContain('rotated')
    const req = h.relay.http.find((r) => r.path === '/bridge/rotate')
    expect(req?.method).toBe('POST')
    expect(parseBridgeAuthHeader(String(req?.headers.authorization))?.keyId).toBe(oldKey.key_id)
    const body = JSON.parse(req?.body.toString() ?? '{}')
    expect(await verifyRotation(body.new_pubkey, body.ts, body.sig_new)).toBe(true)
    const newKey = JSON.parse(readFileSync(p.bridgeKey, 'utf8'))
    expect(newKey.public).toBe(body.new_pubkey)
    // D58: the owner is told to put the NEW key in Railway, with the exact line, and that Railway holds the old one.
    expect(out).toContain(`BRIDGE_PUBKEY=${body.new_pubkey}`)
    expect(out.join('\n')).toMatch(/Railway still trusts the OLD key/)
    expect(newKey.key_id).toBe(bridgeKeyId(b64urlDecode(body.new_pubkey)))
    expect(JSON.parse(readFileSync(p.bridgeKeyPrev, 'utf8')).key_id).toBe(oldKey.key_id)
    const left = readdirSync(h.home).filter((f) => f.endsWith('.tmp') || f === 'bridge.key.next')
    expect(left).toEqual([])
    for (const f of ['bridge.key', 'bridge.key.prev']) expect(statSync(join(h.home, f)).mode & 0o777).toBe(0o600)
    // the live bridge notices the new file and reconnects with the new key
    await h.bridge.poll()
    await waitFor(
      () =>
        h.relay.frames.some(
          (r) =>
            r.direction === 'from_bridge' &&
            r.frame.type === 'hello' &&
            (r.frame as { key_id: string }).key_id === newKey.key_id,
        ),
      4000,
      'hello with the new key',
    )
    await waitFor(() => h.relay.bridgeConnected)
    expect(h.bridge.live).toBe(true)
    expect(h.notes.filter((n) => n.meta.kind === 'system')).toEqual([]) // no supersede notice
  })

  test('a relay that switched on a try whose answer was lost: the retry signs with bridge.key.next, and the switch completes', async () => {
    h = await startHarness({ startBridge: false })
    const p = paths(h.home)
    const { newStoredKey } = await import('../src/keys.ts')
    const next = await newStoredKey()
    writeFileSync(p.bridgeKeyNext, JSON.stringify(next), { mode: 0o600 }) // left by the try whose 200 was lost
    // the old key is past its 5 minutes: the relay trusts only the new one now
    h.relay.bridgeKey = { ...h.relay.bridgeKey, publicKeyB64: next.public, keyId: next.key_id }
    const { out, io } = cliIO()
    expect(await runCli(['rotate'], io, { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl })).toBe(0)
    expect(out.join('\n')).toContain(`new key id ${next.key_id}`)
    expect(JSON.parse(readFileSync(p.bridgeKey, 'utf8')).key_id).toBe(next.key_id)
    expect(existsSync(p.bridgeKeyNext)).toBe(false)
  })
})
