import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { DeviceStore } from '../src/devices.ts'
import { nullLogger } from '../src/log.ts'
import { installMcp, mcpEntry } from '../src/mcp-config.ts'
import { eventually, type Harness, sleep, startHarness, tempHome, waitFor } from './helpers.ts'

// Its waits (waitFor, eventually) are longer than bun's 5 s on a loaded machine.
setDefaultTimeout(t(60_000))

let h: Harness
afterEach(async () => h?.stop())

test('an outbox row the relay never acks is kept across any number of reconnects', async () => {
  h = await startHarness()
  const frame = { v: 1, type: 'receipt', id: '01JBF3V7Q8K2M4N6P8R0S2T4V7', ts: new Date().toISOString() }
  h.bridge.ctx.store.outboxAdd(frame.id, 'receipt', JSON.stringify(frame), Date.now())
  const t = h.bridge.ctx.transport as unknown as { flushOutbox(): void }
  for (let i = 0; i < 50; i++) t.flushOutbox()
  expect(h.bridge.ctx.store.outboxGet(frame.id)).toBeDefined()
})

test('a card the relay refuses fails the tool at once, leaves nothing in the outbox and is never resent', async () => {
  // A fake clock that is never advanced: the 8 s wait for an ack can not run out, so the tool can only fail because the
  // relay's error{ref} reached it.
  const clock = fakeClock()
  h = await startHarness({
    clock,
    relay: {
      rejectBridgeFrame: (f) =>
        f.type === 'card.create' ? { code: 'bad_frame', message: 'card refused for the test' } : undefined,
    },
  })
  const res = await h.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'generic',
    title: 'Refused',
    primary_label: 'Go',
    kill_label: 'Kill it',
    risk: 'low',
    origin: 'chat',
  })
  expect(res.isError).toBe(true)
  expect(res.content[0]?.text).toContain('bad_frame')
  expect(h.bridge.ctx.store.outboxCount()).toBe(0)
  expect(h.bridge.ctx.ledger.list('pending')).toHaveLength(0)
  expect(h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.create')).toHaveLength(1)
})

test('a message collected before the socket dropped is delivered after the reconnect, not lost', async () => {
  h = await startHarness({
    bridge: { random: () => 0, inbound: { settleMs: 6000, maxSettleMs: 12_000 } },
  })
  const sent = await h.app.sendMessage('general', 'collected then dropped')
  await h.relay.expectFrame('ack', (f) => f.ref === sent.id && f.stage === 'delivered', { direction: 'from_bridge' })
  expect(h.notes).toHaveLength(0) // still inside the settle window
  const mark = h.relay.frames.length
  h.relay.dropBridge()
  await h.relay.expectFrame('ready', () => true, { direction: 'to_bridge', since: mark })
  await waitFor(() => h.notes.some((n) => n.content.includes('collected then dropped')), 5000, 'the message')
})

test('install-mcp refuses a .mcp.json linked to a file that is not an mcp.json (~/.claude.json, the Talos config), changing nothing', () => {
  const root = tempHome('talos-agent-')
  const agent = join(root, 'agent')
  mkdirSync(agent, { recursive: true })
  for (const name of ['.claude.json', 'config.json']) {
    const victim = join(root, name)
    const before = JSON.stringify({ mcpServers: {}, keep: name })
    writeFileSync(victim, before, { mode: 0o600 })
    rmSync(join(agent, '.mcp.json'), { force: true })
    symlinkSync(victim, join(agent, '.mcp.json')) // the agent can make this link in its own folder
    expect(() => installMcp(agent, mcpEntry('/opt/talos/bridge', '/tmp/home'), false)).toThrow(/nothing was changed/)
    expect(readFileSync(victim, 'utf8')).toBe(before)
    expect(lstatSync(join(agent, '.mcp.json')).isSymbolicLink()).toBe(true)
  }
})

test('a config.patch is acked only once it has been applied: a failed apply stays unacked and is applied on the replay', async () => {
  h = await startHarness({ bridge: { random: () => 0 } })
  const cfg = h.bridge.ctx.config
  const realApply = cfg.applyPatch.bind(cfg)
  let failures = 1
  cfg.applyPatch = (...args: Parameters<typeof realApply>) => {
    if (failures-- > 0) throw new Error('disk full')
    return realApply(...args)
  }
  const ackOf = (id: string) =>
    h.relay.frames.filter(
      (r) => r.direction === 'from_bridge' && r.frame.type === 'ack' && (r.frame as { ref: string }).ref === id,
    )
  const f = await h.app.sendConfigPatch(cfg.config.rev, { timezone: 'Etc/GMT+5' })
  // The bridge handles frames one at a time, so once a later frame is acked the patch's outcome is already decided.
  const marker = h.relay.sendToBridge({ type: 'device.revoked', device_id: 'd_rjxnk4xufxem5xago5zd' })
  await eventually(() => expect(ackOf(String(marker.id)).length).toBeGreaterThan(0))
  expect(ackOf(f.id)).toHaveLength(0) // the apply threw: no ack, so the relay still holds the frame
  expect(h.relay.buffered((e) => e.frame.id === f.id)).toHaveLength(1)
  expect(cfg.config.timezone).toBe('UTC')
  const mark = h.relay.frames.length
  h.relay.dropBridge()
  await h.relay.expectFrame('ready', () => true, { direction: 'to_bridge', since: mark })
  await waitFor(() => cfg.config.timezone === 'Etc/GMT+5', 4000, 'the replayed patch applied')
  await waitFor(() => ackOf(f.id).length > 0, 4000, 'acked after it was applied')
})

describe('#39 a corrupt devices.json fails closed', () => {
  const jwk = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } as never
  const revokedFile = JSON.stringify({
    version: 1,
    devices: [{ id: 'd_rjxnk4xufxem5xago5zd', name: 'Lost phone', revoked_at: '2026-10-01T00:00:00.000Z' }],
  })

  test('pin() refuses to overwrite a file it cannot parse, so revoked tombstones survive', () => {
    const path = join(tempHome('talos-dev-'), 'devices.json')
    writeFileSync(path, `${revokedFile.slice(0, 40)}<<<corrupt`)
    const before = readFileSync(path, 'utf8')
    const store = new DeviceStore(path)
    expect(store.isCorrupt()).toBe(true)
    expect(store.pinnedKey('d_rjxnk4xufxem5xago5zd')).toBeUndefined()
    const r = store.pin({ id: 'd_rjxnk4xufxem5xago5zd', name: 'Back again', pubkey_jwk: jwk }, new Date().toISOString())
    expect(r).toEqual({ ok: false, reason: 'corrupt' })
    expect(() => store.revoke('d_other', new Date().toISOString())).toThrow(/unreadable/)
    expect(readFileSync(path, 'utf8')).toBe(before)
    // once the owner repairs the file, the tombstone is back in force and nothing was lost
    writeFileSync(path, revokedFile)
    const fixed = new DeviceStore(path)
    expect(fixed.isCorrupt()).toBe(false)
    expect(fixed.pin({ id: 'd_rjxnk4xufxem5xago5zd', name: 'x', pubkey_jwk: jwk }, 'now')).toEqual({
      ok: false,
      reason: 'revoked',
    })
  })
})

test('a bridge pointed at a plain-http remote relay will not start, and signed HTTP calls to it are refused', async () => {
  h = await startHarness({ startBridge: false })
  const env = { ...h.bridge.ctx.env, relayUrl: 'http://relay.example.com' }
  const calls: string[] = []
  const bridge = await Bridge.create({
    env,
    logger: nullLogger,
    fetchFn: async (u) => {
      calls.push(u)
      return new Response('{}')
    },
  })
  expect(() => bridge.start()).toThrow(/https/)
  await expect(bridge.ctx.http.post({ type: 'status' } as never)).rejects.toThrow(/https/)
  expect(calls).toEqual([]) // nothing, signed or not, went out over cleartext
  await bridge.stop()
})

test('history.page is cut by bytes: 100 big messages come back as a page that fits, with has_more', async () => {
  h = await startHarness()
  const store = h.bridge.ctx.store
  for (let i = 0; i < 100; i++) {
    store.addMessage({
      id: `m_${String(i).padStart(26, '0')}`,
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: 'h'.repeat(30_000),
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      seq: i + 1, // numbered, as delivered rows are: the app continues from the lowest seq it was shown
    } as never)
  }
  await h.app.sendHistoryRequest('general', { request_id: 'rbig', limit: 100 })
  const page = await h.relay.expectFrame('history.page', (f) => f.request_id === 'rbig', {
    answerTo: 'rbig',
    direction: 'from_bridge',
  })
  const rec = h.relay.frames.find((r) => r.direction === 'from_bridge' && r.frame.type === 'history.page')
  expect(Buffer.byteLength(JSON.stringify(rec?.raw))).toBeLessThan(262_144)
  expect(page.has_more).toBe(true)
  expect(page.messages.length).toBeGreaterThan(0)
  expect(page.messages.length).toBeLessThan(100)
  expect(page.messages.at(-1)?.id).toBe(`m_${'99'.padStart(26, '0')}`) // newest end of the window is kept
  // timing-ok: negative window: the history page must not drop the socket
  await sleep(200)
  await eventually(() => expect(h.relay.bridgeConnected).toBe(true))
})
