// R0754 review F1: a bare line on hub.sock gets the same rules inside the bridge that the CLI applies to an agent. The hub cannot
// tell the owner's terminal from an agent, so the rules apply to both (decided by Pantheon).
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId } from '@talos-app/protocol'
import { loadExampleConfig, t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { BridgeRefusedError, callBridge } from '../src/cli-link.ts'
import { paths } from '../src/config.ts'
import { replyFrame } from '../src/frames-out.ts'
import { HOME_NEVER } from '../src/guards/rules.ts'
import { HistoryStore } from '../src/history-store.ts'
import { cliParityRefusal } from '../src/hub/cli-parity.ts'
import { pgidOf } from '../src/hub/server.ts'
import { OwedRemovals } from '../src/owed-removals.ts'
import { RelayHttpError } from '../src/relay-http.ts'
import { SETTINGS_LOCKED } from '../src/trust.ts'
import { workersJsonPath } from '../src/worker/files.ts'
import { type Harness, sleep, startHarness, systemNotices, tempHome, waitFor } from './helpers.ts'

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

  // #1709: before this, nothing told the relay again, and the removed phone could go on reading.
  test(
    'a removal the relay did not take is remembered and sent again, also after a restart',
    async () => {
      h = await startHarness()
      const { ctx } = h.bridge
      const lost = Object.keys(h.pinned)[0] as string
      const kept = 'd_bbbbbbbbbbbbbbbbbbbb'
      addDevice(h.home, kept)
      ctx.store.kvSet('last_owner_device', JSON.stringify({ device_id: kept, at: Date.now() - 60_000 }))
      const owed = () => JSON.parse(ctx.store.kvGet('owed_removals') ?? '[]') as string[]
      const said = (words: string) => systemNotices(h as Harness).filter((n) => n.includes(words)).length
      const asked: string[] = []
      let answer: Error | undefined = new TypeError('fetch failed')
      ctx.http.revokeDevice = async (id) => {
        asked.push(id)
        if (answer) throw answer
        return { ok: true }
      }
      const out: string[] = []
      const io = {
        out: (l: string) => out.push(l),
        err: (l: string) => out.push(l),
        prompt: async () => 'n',
        sleep: async () => {},
        now: () => Date.now(),
      }
      const revoke = () =>
        runCli(['devices', 'revoke', lost], io, { TALOS_APP_HOME: h?.home, TALOS_APP_RELAY_URL: h?.relay.httpUrl })
      // a bridge that starts now: nothing in memory, only its store
      const restarted = async () => {
        const n = asked.length
        new OwedRemovals(ctx).tick()
        await waitFor(() => asked.length > n, t(5000))
        await sleep(t(50))
      }

      expect(await revoke()).not.toBe(0)
      expect(out.join('\n')).toContain("you don't need to run this again")
      expect(owed()).toEqual([lost])
      // a proxy's 404 is not the relay's answer
      answer = new RelayHttpError(404, 'POST -> 404', 'Application not found')
      await restarted()
      expect(owed()).toEqual([lost])
      answer = undefined
      await restarted()
      await waitFor(() => owed().length === 0, t(5000))
      await waitFor(() => said('is now signed out on the server too') === 1, t(5000))

      // refused for good: let go only with a line to the owner
      ctx.store.kvSet('owed_removals', JSON.stringify([lost]))
      answer = new RelayHttpError(403, 'POST -> 403', 'forbidden')
      await restarted()
      await waitFor(() => said('The server refused to remove') === 1, t(5000))
      await waitFor(() => owed().length === 0, t(5000))

      // a device that is approved here is never removed by an old entry
      ctx.store.kvSet('owed_removals', JSON.stringify([kept]))
      const n = asked.length
      new OwedRemovals(ctx).tick()
      await waitFor(() => owed().length === 0, t(5000))
      expect(asked.length).toBe(n)
    },
    t(90_000),
  )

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

  test('the terminal flag does not help a proven thread session: it is still refused and nothing reaches the relay', async () => {
    const home = await start()
    ;(h as Harness).bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - 1000))
    const e = await refusal(callBridge(sock(home), 'peer_create', { name: 'alice' }, { proof, terminal: true }))
    expect((e as BridgeRefusedError).code).toBe('not_available')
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

/** The device the owner's latest message came from, and when, as the bridge records it. */
const latestDevice = (x: Harness, id: string, at = Date.now() - 60_000) =>
  x.bridge.ctx.store.kvSet('last_owner_device', JSON.stringify({ device_id: id, at }))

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
    latestDevice(h, 'd_bbbbbbbbbbbbbbbbbbbb', Date.now() - 3_600_000)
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

  test(
    '(1429) on the socket: older outside text in a live session thread and his words 2 minutes ago warn (printed, audited) and run; an hour ago refuses',
    async () => {
      h = await startHarness()
      const first = Object.keys(h.pinned)[0] as string
      await callBridge(sock(h.home), 'peer_create', { name: 'alice' }) // the relay knows alice before any outside text exists
      writeFileSync(
        workersJsonPath(h.home),
        JSON.stringify({
          v: 1,
          supervisor: { pid: 1, heartbeat_at: '2026-11-19T00:00:00.000Z', workers_supported: true },
          threads: {
            trip: {
              state: 'busy',
              session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
              tmux: 't-trip',
              pane_pid: 1,
              cwd: '/home/alex/trip',
              error: null,
            },
          },
        }),
      )
      h.bridge.ctx.store.kvSet('outside_text_at:trip', String(Date.now() - 30 * 60_000))
      latestDevice(h, first, Date.now() - 2 * 60_000)
      const seen: string[] = []
      const e = await callBridge(
        sock(h.home),
        'peer_link_mint',
        { name: 'alice' },
        { onWarning: (l) => seen.push(l) },
      ).catch((x) => x)
      // the relay stub has no code-minted peer, so the op fails AFTER the gate: the notice still comes through
      expect(e).toBeInstanceOf(RelayHttpError)
      expect((e as RelayHttpError).status).toBe(409)
      expect(seen.join('\n')).toMatch(/^talos-app peer link: .*outside text reached thread trip/)
      // the owner is told too, once, naming the op, the peer and the thread whose outside text was let through
      const hx = h
      await waitFor(() => systemNotices(hx).length > 0)
      const told = systemNotices(h).filter((x) => x.includes('outside text in thread trip'))
      expect(told.length).toBe(1)
      expect(told[0]).toContain('"peer link" for "alice"')
      latestDevice(h, first, Date.now() - 60 * 60_000)
      const old = await refusal(callBridge(sock(h.home), 'peer_link_mint', { name: 'alice' }))
      expect((old as BridgeRefusedError).code).toBe('outside_text')
      await sleep(t(100))
      expect(systemNotices(h).filter((x) => x.includes('outside text in thread trip')).length).toBe(1) // a refusal posts nothing
    },
    t(30_000),
  )
  test('(1429) the parity gate writes an audit line when it lets a warned op through, and none for a refusal', () => {
    const home = tempHome('talos-parity-')
    const store = new HistoryStore(join(home, 'history.sqlite'))
    const now = Date.now()
    store.kvSet('last_owner_device', JSON.stringify({ device_id: 'd_aaaaaaaaaaaaaaaaaaaa', at: now - 2 * 60_000 }))
    store.kvSet('outside_text_at:trip', String(now - 30 * 60_000))
    writeFileSync(
      workersJsonPath(home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-19T00:00:00.000Z', workers_supported: true },
        threads: {
          trip: {
            state: 'busy',
            session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
            tmux: 't-trip',
            pane_pid: 1,
            cwd: '/home/alex/trip',
            error: null,
          },
        },
      }),
    )
    const logged: Array<[string, Record<string, unknown> | undefined]> = []
    const ctx = {
      store,
      clock: { now: () => now },
      paths: { home },
      config: { config: loadExampleConfig('default') },
      log: { info: (m: string, f?: Record<string, unknown>) => logged.push([m, f]), warn: () => {} },
    } as never
    const seen: string[] = []
    expect(cliParityRefusal(ctx, 'peer_link_mint', { name: 'alice' }, { warn: (l) => seen.push(l) })).toBeUndefined()
    expect(seen.length).toBe(1)
    expect(logged).toEqual([['agent cli', { session: 'hub', command: 'peer link', outcome: 'warned' }]])
    store.kvSet('outside_text_at:general', String(now - 60_000)) // after his words: a refusal, no audit line from here
    logged.length = 0
    expect(cliParityRefusal(ctx, 'peer_link_mint', { name: 'alice' })?.code).toBe('outside_text')
    expect(logged).toEqual([])
    store.close()
  })
  test(
    '(1429) the terminal flag skips the outside-text check on the socket; without it the same state refuses',
    async () => {
      h = await startHarness()
      latestDevice(h, Object.keys(h.pinned)[0] as string, Date.now() - 60 * 60_000)
      h.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - 1000))
      const no = await refusal(callBridge(sock(h.home), 'peer_create', { name: 'alice' }))
      expect((no as BridgeRefusedError).code).toBe('outside_text')
      expect(no.message).toContain('run it in a terminal')
      expect(peerCalls(h)).toEqual([])
      const yes = await callBridge(sock(h.home), 'peer_create', { name: 'alice' }, { terminal: true }).catch((x) => x)
      if (yes instanceof Error) expect(yes).not.toBeInstanceOf(BridgeRefusedError)
      expect(peerCalls(h).length).toBeGreaterThan(0)
      // the flag is the caller's word: overriding outside text tells the owner, so a faked terminal is never silent
      const hx = h
      await waitFor(() => systemNotices(hx).some((x) => x.includes('ran from a terminal while outside text')))
      expect(systemNotices(h).filter((x) => x.includes('ran from a terminal')).length).toBe(1)
    },
    t(15_000),
  ) // above its two waits as the timing lint counts them (9 s)
  test('(1429) the command sends the terminal flag only from a terminal: runCli peer create', async () => {
    h = await startHarness()
    latestDevice(h, Object.keys(h.pinned)[0] as string, Date.now() - 60 * 60_000)
    h.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - 1000))
    const hy = h
    const run = async (isTerminal: boolean) => {
      const out: string[] = []
      const io = {
        out: (l: string) => out.push(l),
        err: (l: string) => out.push(l),
        prompt: async () => 'n',
        sleep: async () => {},
        now: () => Date.now(),
        isTerminal,
      }
      await runCli(['peer', 'create', 'alice'], io, { TALOS_APP_HOME: hy.home, TALOS_APP_RELAY_URL: hy.relay.httpUrl })
      return out.join('\n')
    }
    expect(await run(false)).toMatch(/outside text/)
    expect(peerCalls(h)).toEqual([])
    await run(true)
    expect(peerCalls(h).length).toBeGreaterThan(0)
  })
  test('(1429) the parity gate writes a terminal audit line when the flag skips the check', () => {
    const home = tempHome('talos-parity-')
    const store = new HistoryStore(join(home, 'history.sqlite'))
    store.kvSet('outside_text_at:general', String(Date.now() - 1000))
    const logged: Array<[string, Record<string, unknown> | undefined]> = []
    const ctx = {
      store,
      clock: { now: () => Date.now() },
      paths: { home },
      config: { config: loadExampleConfig('default') },
      log: { info: (m: string, f?: Record<string, unknown>) => logged.push([m, f]), warn: () => {} },
    } as never
    expect(cliParityRefusal(ctx, 'peer_link_mint', { name: 'alice' }, { terminal: true })).toBeUndefined()
    expect(logged).toEqual([['agent cli', { session: 'hub', command: 'peer link', outcome: 'terminal' }]])
    logged.length = 0
    expect(cliParityRefusal(ctx, 'peer_link_mint', { name: 'alice' })?.code).toBe('outside_text')
    expect(logged).toEqual([])
    store.close()
  })
  test('(1429) on the socket: outside text after his words 2 minutes ago still refuses', async () => {
    h = await startHarness()
    latestDevice(h, Object.keys(h.pinned)[0] as string, Date.now() - 2 * 60_000)
    h.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - 60_000))
    const e = await refusal(callBridge(sock(h.home), 'peer_link_mint', { name: 'alice' }))
    expect((e as BridgeRefusedError).code).toBe('outside_text')
  })

  test('the device his latest message came from is not revoked, and neither is any when the bridge cannot tell', async () => {
    h = await startHarness()
    const first = Object.keys(h.pinned)[0] as string
    addDevice(h.home, 'd_bbbbbbbbbbbbbbbbbbbb')
    h.bridge.ctx.devices.revoke(first, new Date().toISOString())
    // no record of where his latest message came from
    const unknown = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: first }))
    expect(unknown.message).toBe(
      "talos-app devices revoke: I can't tell which device the owner's latest message came from, so no approved device is revoked for the agent. Use the app, or revoke it from another device.",
    )
    latestDevice(h, first)
    const same = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: first }))
    expect(same.message).toBe(
      "talos-app devices revoke: that is the device the owner's latest message came from; revoking it would lock him out. Use the app, or revoke it from another device.",
    )
    expect(revokeCalls(h)).toEqual([])
    latestDevice(h, 'd_bbbbbbbbbbbbbbbbbbbb')
    const ok = await callBridge(sock(h.home), 'devices_revoke', { id: first }).catch((x) => x)
    if (ok instanceof Error) expect(ok).not.toBeInstanceOf(BridgeRefusedError)
    expect(revokeCalls(h).length).toBe(1)
  })
})
