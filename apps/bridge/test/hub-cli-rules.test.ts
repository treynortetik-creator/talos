// R0754 review F1: a bare line on hub.sock gets the same rules inside the bridge that the CLI applies to an agent. The hub cannot
// tell the owner's terminal from an agent, so the rules apply to both (decided by Pantheon).
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { BridgeRefusedError, callBridge } from '../src/cli-link.ts'
import { paths } from '../src/config.ts'
import { replyFrame } from '../src/frames-out.ts'
import { pgidOf } from '../src/hub/server.ts'
import { OwedRemovals } from '../src/owed-removals.ts'
import { RelayHttpError } from '../src/relay-http.ts'
import { addPinnedDevice, type Harness, sleep, startHarness, systemNotices, waitFor } from './helpers.ts'
import { spokenAgo } from './spoken-ago.ts'
import { accessAsks, twoDevices } from './two-devices.ts'

setDefaultTimeout(t(12_000))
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
/** A command run's in and out, collected, with or without a terminal. */
const cliRun = (out: string[], isTerminal: boolean) => ({
  out: (l: string) => out.push(l),
  err: (l: string) => out.push(l),
  prompt: async () => 'n',
  sleep: async () => {},
  now: () => Date.now(),
  isTerminal,
})

/** A share link's id: `n` tells them apart. */
const shareId = (n: number) => `sh_${String(n).padStart(26, '0')}`

/** The server's part, which the fake relay has none of: link 9 is unknown to it, and the label `boom` makes it fail. */
function fakeShareLinks(h: Harness) {
  let made = 0
  h.bridge.ctx.http.createShareToken = async (a) => {
    if (a.label === 'boom') throw new Error('no server')
    return { token: { id: shareId(++made), label: a.label }, secret: 's' } as never
  }
  h.bridge.ctx.http.revokeShareToken = async (id) => id !== shareId(9)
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

describe('the last approved device is never revoked, lock or not', () => {
  test('on the socket, after the local mark', async () => {
    h = await startHarness()
    const only = Object.keys(h.pinned)[0] as string
    h.bridge.ctx.devices.revoke(only, new Date().toISOString())
    const e = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: only }))
    expect((e as BridgeRefusedError).code).toBe('last_device')
    expect(revokeCalls(h)).toEqual([])
  })

  // #1709: before this, nothing told the relay again, and the removed phone could go on reading.
  test(
    'a removal the relay did not take is remembered and sent again, also after a restart',
    async () => {
      h = await startHarness()
      const { ctx } = h.bridge
      const lost = Object.keys(h.pinned)[0] as string
      const kept = 'd_bbbbbbbbbbbbbbbbbbbb'
      addPinnedDevice(h.home, kept)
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
})

// ---- round 3, R4 and R5: the hub runs the CLI's agent rules exactly ----------------------------------------------------------

/** The device the owner's latest message came from, and when, as the bridge records it. */
const latestDevice = (x: Harness, id: string, at = Date.now() - 60_000) =>
  x.bridge.ctx.store.kvSet('last_owner_device', JSON.stringify({ device_id: id, at }))

describe('R4: the lock and the outside-text and latest-device rules hold on the socket as in the CLI', () => {
  test('outside text since the owner last spoke blocks manual credentials and revoke, but only warns for a link code', async () => {
    const two = await twoDevices()
    const { first } = two
    h = two.h
    latestDevice(h, 'd_bbbbbbbbbbbbbbbbbbbb', Date.now() - 3_600_000)
    h.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - 1000)) // outside text AFTER his latest words
    for (const [op, args, name] of accessAsks(first)) {
      const e = await refusal(callBridge(sock(h.home), op, args))
      expect((e as BridgeRefusedError).code, op).toBe('outside_text')
      expect(e.message, op).toMatch(new RegExp(`^talos-app ${name}: outside text .*terminal`, 's'))
    }
    expect(peerCalls(h)).toEqual([])
    expect(revokeCalls(h)).toEqual([])
    const inbox = await callBridge(sock(h.home), 'peer_create', { name: 'work', for_link: true })
    expect(Object.keys(inbox as object)).toEqual(['conn_id'])
    expect(await callBridge(sock(h.home), 'peer_link_mint', { name: 'work' })).toHaveProperty('code')
    const notices = () => systemNotices(h as Harness).filter((n) => n.includes('asked for a link code'))
    await waitFor(() => notices().length > 0)
    expect(notices()).toHaveLength(1)
    // delete and list are not held back by it
    for (const [op, args] of [
      ['peer_delete', { name: 'alice' }],
      ['peer_list', {}],
    ] as const) {
      const r = await callBridge(sock(h.home), op, args).catch((x) => x)
      if (r instanceof Error) expect(r, op).not.toBeInstanceOf(BridgeRefusedError)
    }
  }) // above its two waits as the timing lint counts them (9 s)
  test('for two hours after speech these requests are not taken from here; a terminal and a link code are', async () => {
    const two = await twoDevices()
    h = two.h
    const said = (op: string, args: object, terminal = false) =>
      callBridge(sock((h as Harness).home), op, args as never, { terminal }).then(String, (e: Error) => e.message)
    for (const minutes of [1, 121]) {
      spokenAgo(h.bridge.ctx, minutes)
      const links = [
        ['share_mint', { label: 'x', device_id: two.first, files: false }],
        ['share_revoke', { id: shareId(1) }],
      ] as const
      for (const [op, args] of [...accessAsks(two.first), ...links]) {
        expect((await said(op, args)).includes('spoke aloud'), op).toBe(minutes === 1)
        expect(await said(op, args, true), op).not.toContain('spoke aloud')
      }
      const told = () => systemNotices(h as Harness).filter((n) => n.includes('ran from a terminal')).length
      const removal =
        "A device removal was started within two hours of you speaking in Hands-free. If that wasn't you, check Settings, under Account & devices." // prettier-ignore
      const removals = () => systemNotices(h as Harness).filter((n) => n === removal).length
      await waitFor(() => told() === 2 && removals() === 1) // one per request at 1 minute; none is added after two hours
      expect(await said('peer_create', { name: `work${minutes}`, for_link: true })).not.toContain('spoke aloud')
      expect(await said('peer_link_mint', { name: `work${minutes}` })).not.toContain('spoke aloud')
      fakeShareLinks(h)
      const env = { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl }
      expect(await runCli(['share', 'revoke', shareId(1)], cliRun([], true), env)).toBe(0)
    }
  })
  test('a link that lets a device send to Talos is told to the owner when it is made or revoked, once', async () => {
    h = await startHarness()
    fakeShareLinks(h)
    const device_id = Object.keys(h.pinned)[0] as string
    const call = (op: string, args: object, terminal = false) =>
      callBridge(sock((h as Harness).home), op, args as never, { terminal }).catch(() => {})
    await call('share_mint', { label: 'boom', device_id, files: false })
    await call('share_mint', { label: 'My "phone"\n2026', device_id, files: false }, true)
    for (const n of [1, 1, 9, 2]) await call('share_revoke', { id: shareId(n) })
    await waitFor(() => systemNotices(h as Harness).length >= 3)
    expect(systemNotices(h)).toEqual([
      `A link that lets a device send to Talos was made: "My 'phone' 2026". If that wasn't you, revoke it in Settings, under Share from other apps.`,
      `The link "My 'phone' 2026" that let a device send to Talos was revoked.`,
      'A link that let a device send to Talos was revoked.',
    ])
  })
  test('(1429) the command sends the terminal flag only from a terminal: runCli peer create', async () => {
    h = await startHarness()
    latestDevice(h, Object.keys(h.pinned)[0] as string, Date.now() - 60 * 60_000)
    h.bridge.ctx.store.kvSet('outside_text_at:general', String(Date.now() - 1000))
    const hy = h
    const run = async (isTerminal: boolean) => {
      const out: string[] = []
      const env = { TALOS_APP_HOME: hy.home, TALOS_APP_RELAY_URL: hy.relay.httpUrl }
      await runCli(['peer', 'create', 'alice'], cliRun(out, isTerminal), env)
      return out.join('\n')
    }
    expect(await run(false)).toMatch(/outside text/)
    expect(peerCalls(h)).toEqual([])
    await run(true)
    expect(peerCalls(h).length).toBeGreaterThan(0)
  })

  test('the device his latest message came from is not revoked, and neither is any when the bridge cannot tell', async () => {
    const two = await twoDevices()
    const { first } = two
    h = two.h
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
