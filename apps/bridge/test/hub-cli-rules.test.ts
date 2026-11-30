// R0754 review F1: a bare line on hub.sock gets the same rules inside the bridge that the CLI applies to an agent. The hub cannot
// tell the owner's terminal from an agent, so the rules apply to both (decided by Pantheon).
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId } from '@talos-app/protocol'
import { runCli } from '../src/cli.ts'
import { BridgeRefusedError, callBridge } from '../src/cli-link.ts'
import { paths } from '../src/config.ts'
import { replyFrame } from '../src/frames-out.ts'
import { HOME_NEVER } from '../src/guards/rules.ts'
import { pgidOf } from '../src/hub/server.ts'
import { SETTINGS_LOCKED } from '../src/trust.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const sock = (home: string) => paths(home).hubSock
const LOCKED = "The settings lock is on, so this can't change peers. Turn the lock off in Settings, or use the app."
const refusal = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error
  }
  throw new Error('expected a refusal')
}
const peerCalls = (x: Harness) => x.relay.http.filter((r) => r.path.startsWith('/bridge/peers'))
const revokeCalls = (x: Harness) => x.relay.http.filter((r) => /\/bridge\/devices\/.*\/revoke$/.test(r.path))

describe('the settings lock holds on the socket, owner terminal included', () => {
  test('peer_create, peer_rotate and peer_delete are refused with the lock on, and the relay hears nothing', async () => {
    h = await startHarness({ config: (c) => ({ ...c, settings_lock: true }) as never })
    for (const [op, args] of [
      ['peer_create', { name: 'alice' }],
      ['peer_rotate', { name: 'alice' }],
      ['peer_delete', { name: 'alice' }],
    ] as const) {
      const e = await refusal(callBridge(sock(h.home), op, args))
      expect(e).toBeInstanceOf(BridgeRefusedError)
      expect(e.message).toBe(LOCKED)
      expect((e as BridgeRefusedError).code).toBe('settings_locked')
    }
    expect(peerCalls(h)).toEqual([])
  })

  test('with the lock off the bridge does not refuse them', async () => {
    h = await startHarness()
    const e = await callBridge(sock(h.home), 'peer_create', { name: 'alice' }).catch((x) => x)
    if (e instanceof Error) expect(e).not.toBeInstanceOf(BridgeRefusedError)
    expect(peerCalls(h).length).toBeGreaterThan(0)
  })
})

function addDevice(home: string, id: string) {
  const f = JSON.parse(readFileSync(paths(home).devicesJson, 'utf8')) as { devices: unknown[] }
  f.devices.push({
    id,
    name: 'Second',
    pubkey_jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
    pinned_at: new Date().toISOString(),
  })
  writeFileSync(paths(home).devicesJson, JSON.stringify(f), { mode: 0o600 })
}

describe('the last approved device is never revoked, lock or not', () => {
  test('on the socket, after the local mark', async () => {
    h = await startHarness()
    const only = Object.keys(h.pinned)[0] as string
    h.bridge.ctx.devices.revoke(only, new Date().toISOString())
    const e = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: only }))
    expect((e as BridgeRefusedError).code).toBe('last_device')
    expect(revokeCalls(h)).toEqual([])
  })

  test('a device that has another approved one beside it is revoked as before', async () => {
    h = await startHarness()
    const first = Object.keys(h.pinned)[0] as string
    addDevice(h.home, 'd_bbbbbbbbbbbbbbbbbbbb')
    h.bridge.ctx.store.kvSet(
      'last_owner_device',
      JSON.stringify({ device_id: 'd_bbbbbbbbbbbbbbbbbbbb', at: Date.now() - 60_000 }),
    )
    h.bridge.ctx.devices.revoke(first, new Date().toISOString())
    const r = await callBridge(sock(h.home), 'devices_revoke', { id: first }).catch((x) => x)
    if (r instanceof Error) expect(r).not.toBeInstanceOf(BridgeRefusedError)
    expect(revokeCalls(h).length).toBe(1)
  })

  test('the command refuses before it marks anything, so the owner is not left locked out here', async () => {
    h = await startHarness()
    const only = Object.keys(h.pinned)[0] as string
    const out: string[] = []
    const io = {
      out: (l: string) => out.push(l),
      err: (l: string) => out.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    const code = await runCli(['devices', 'revoke', only], io, {
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
    })
    expect(code).not.toBe(0)
    expect(out.join('\n')).toContain('last approved device')
    expect(h.bridge.ctx.devices.isRevoked(only)).toBe(false)
  })
})

describe('a thread session posts only into its own thread', () => {
  const NONCE = 'test-nonce-0123456789abcdef'
  const thread = (id: string) => ({
    id,
    name: id,
    kind: 'fixed',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    session: 'dedicated',
  })
  async function start() {
    h = await startHarness({
      config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
        ...c,
        threads: [...c.threads, thread('trip'), thread('garden')],
        dedicated: { enabled: true },
      })) as never,
    })
    await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
    const home = h.home
    writeFileSync(
      join(home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true, reads_control: true },
        threads: {
          trip: {
            state: 'live',
            session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
            tmux: 't-trip',
            pane_pid: pgidOf(process.pid),
            cwd: home,
            error: null,
          },
        },
      }),
    )
    mkdirSync(join(home, 'workers', 'trip'), { recursive: true })
    writeFileSync(join(home, 'workers', 'trip', 'nonce'), NONCE)
    return home
  }
  const frameTo = (thread_id: string) =>
    replyFrame(Date.now(), {
      id: newId('m'),
      thread_id,
      author: 'agent',
      kind: 'text',
      text: 'hi',
      format: 'plain',
      attachments: [],
      via: 'headless',
      created_at: new Date().toISOString(),
    } as never)
  const proof = { thread_id: 'trip', pid: process.pid, nonce: NONCE }

  test('its own thread: sent. Another thread: refused. Any other operation: refused', async () => {
    const home = await start()
    const ok = await callBridge(sock(home), 'reply', { frame: frameTo('trip') }, { proof })
    expect(ok).toMatchObject({ state: expect.stringMatching(/acked|queued/) })
    const other = await refusal(callBridge(sock(home), 'reply', { frame: frameTo('garden') }, { proof }))
    expect((other as BridgeRefusedError).code).toBe('not_owner')
    const peer = await refusal(callBridge(sock(home), 'peer_list', {}, { proof }))
    expect((peer as BridgeRefusedError).code).toBe('not_available')
    expect(peerCalls(h as Harness)).toEqual([])
  })

  test('a wrong nonce is refused', async () => {
    const home = await start()
    const bad = await refusal(
      callBridge(sock(home), 'reply', { frame: frameTo('trip') }, { proof: { ...proof, nonce: 'x'.repeat(30) } }),
    )
    expect((bad as BridgeRefusedError).code).toBe('not_owner')
  })

  test('no proof: the caller is Main, as a main-session hook is', async () => {
    const home = await start()
    const r = await callBridge(sock(home), 'reply', { frame: frameTo('garden') })
    expect(r).toMatchObject({ state: expect.stringMatching(/acked|queued/) })
  })
})

describe('the socket is a name the guards deny, like bridge.key', () => {
  test('is in the list of names no command may touch', () => {
    expect(HOME_NEVER).toContain('run/hub.sock')
  })
})

// ---- round 3, R4 and R5: the hub runs the CLI's agent rules exactly ----------------------------------------------------------

const LAST_DEVICE_LINE = "That's the last approved device, so removing it would lock the owner out of Talos."
/** The device the owner's latest message came from, and when, as the bridge records it. */
const latestDevice = (x: Harness, id: string, at = Date.now() - 60_000) =>
  x.bridge.ctx.store.kvSet('last_owner_device', JSON.stringify({ device_id: id, at }))

describe('R5: the last-device line is one sentence, CLI and hub alike', () => {
  test('on the socket', async () => {
    h = await startHarness()
    const only = Object.keys(h.pinned)[0] as string
    h.bridge.ctx.devices.revoke(only, new Date().toISOString())
    const e = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: only }))
    expect(e.message).toBe(LAST_DEVICE_LINE)
  })

  test('from the command, before it marks anything', async () => {
    h = await startHarness()
    const only = Object.keys(h.pinned)[0] as string
    const out: string[] = []
    const io = {
      out: (l: string) => out.push(l),
      err: (l: string) => out.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    await runCli(['devices', 'revoke', only], io, { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl })
    expect(out.join('\n')).toContain(LAST_DEVICE_LINE)
  })
})

describe('R4: the lock and the outside-text and latest-device rules hold on the socket as in the CLI', () => {
  test('with the lock on, peer_link_mint and peer_link_get are refused like the rest, and devices_revoke with the settings line', async () => {
    h = await startHarness({ config: (c) => ({ ...c, settings_lock: true }) as never })
    for (const [op, args] of [
      ['peer_link_mint', { name: 'alice' }],
      ['peer_link_get', { name: 'alice' }],
    ] as const) {
      const e = await refusal(callBridge(sock(h.home), op, args))
      expect((e as BridgeRefusedError).code, op).toBe('settings_locked')
      expect(e.message, op).toBe(LOCKED)
    }
    const first = Object.keys(h.pinned)[0] as string
    addDevice(h.home, 'd_bbbbbbbbbbbbbbbbbbbb')
    h.bridge.ctx.devices.revoke(first, new Date().toISOString())
    const e = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: first }))
    expect((e as BridgeRefusedError).code).toBe('settings_locked')
    expect(e.message).toBe(SETTINGS_LOCKED)
    expect(peerCalls(h)).toEqual([])
    expect(revokeCalls(h)).toEqual([])
  })

  test('outside text since the owner last spoke refuses create, rotate, link and revoke (not delete, not list), as the CLI does', async () => {
    h = await startHarness()
    const first = Object.keys(h.pinned)[0] as string
    addDevice(h.home, 'd_bbbbbbbbbbbbbbbbbbbb')
    latestDevice(h, 'd_bbbbbbbbbbbbbbbbbbbb', Date.now() - 120_000)
    h.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - 1000)) // outside text AFTER his latest words
    h.bridge.ctx.devices.revoke(first, new Date().toISOString())
    const asks: [string, Record<string, unknown>, string][] = [
      ['peer_create', { name: 'alice' }, 'peer create'],
      ['peer_rotate', { name: 'alice' }, 'peer rotate'],
      ['peer_link_mint', { name: 'alice' }, 'peer link'],
      ['devices_revoke', { id: first }, 'devices revoke'],
    ]
    for (const [op, args, name] of asks) {
      const e = await refusal(callBridge(sock(h.home), op, args))
      expect((e as BridgeRefusedError).code, op).toBe('outside_text')
      expect(e.message, op).toMatch(new RegExp(`^talos-app ${name}: outside text .*terminal`, 's'))
    }
    expect(peerCalls(h)).toEqual([])
    expect(revokeCalls(h)).toEqual([])
    // delete and list are not held back by it
    for (const [op, args] of [
      ['peer_delete', { name: 'alice' }],
      ['peer_list', {}],
    ] as const) {
      const r = await callBridge(sock(h.home), op, args).catch((x) => x)
      if (r instanceof Error) expect(r, op).not.toBeInstanceOf(BridgeRefusedError)
    }
  })

  test('the device his latest message came from is not revoked, and neither is any when the bridge cannot tell', async () => {
    h = await startHarness()
    const first = Object.keys(h.pinned)[0] as string
    addDevice(h.home, 'd_bbbbbbbbbbbbbbbbbbbb')
    h.bridge.ctx.devices.revoke(first, new Date().toISOString())
    // no record of where his latest message came from
    const unknown = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: first }))
    expect(unknown.message).toBe(
      "talos-app devices revoke: I can't tell which device the owner's latest message came from, so no approved device is revoked for the agent. He can do it in a terminal. Use the app, or revoke it from another device.",
    )
    latestDevice(h, first)
    const same = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: first }))
    expect(same.message).toBe(
      "talos-app devices revoke: that is the device the owner's latest message came from; revoking it would lock him out. He can do it in a terminal. Use the app, or revoke it from another device.",
    )
    expect(revokeCalls(h)).toEqual([])
    latestDevice(h, 'd_bbbbbbbbbbbbbbbbbbbb')
    const ok = await callBridge(sock(h.home), 'devices_revoke', { id: first }).catch((x) => x)
    if (ok instanceof Error) expect(ok).not.toBeInstanceOf(BridgeRefusedError)
    expect(revokeCalls(h).length).toBe(1)
  })
})
