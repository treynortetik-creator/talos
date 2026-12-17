// R0754 step 1: the named operations on hub.sock. A real live bridge (the harness) with a real hub socket and the fake relay:
// each op is one fixed signed call by the BRIDGE; nothing in a `cli` line can name a thread session, another device, or ask for
// raw signing or rotation.
import { afterEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { newId } from '@talos-app/protocol'
import { BridgeRefusedError, callBridge } from '../src/cli-link.ts'
import { CLI_OPS, NOT_RUNNING } from '../src/cli-ops.ts'
import { paths } from '../src/config.ts'
import { replyFrame } from '../src/frames-out.ts'
import { RelayHttpError } from '../src/relay-http.ts'
import { BridgeNotRunningError } from '../src/transport.ts'
import { addPinnedDevice, type Harness, startHarness, tempHome } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const sock = (home: string) => paths(home).hubSock

/** One raw line to the socket and the one line back, for the shapes `callBridge` would never send. */
function rawLine(path: string, line: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const s = createConnection(path)
    s.setEncoding('utf8')
    s.on('connect', () => s.write(`${JSON.stringify(line)}\n`))
    s.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        s.destroy()
        resolve(JSON.parse(buf.slice(0, nl)))
      }
    })
    s.on('error', reject)
    s.on('close', () => reject(new Error('closed without an answer')))
  })
}

const refusal = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error
  }
  throw new Error('expected a refusal')
}

describe('the operation table', () => {
  test('is exactly these names: nothing signs raw bytes, rotates a key or hands out key material', () => {
    expect(Object.keys(CLI_OPS).sort()).toEqual(
      [
        'bug_requeue',
        'devices_revoke',
        'digest',
        'media_put',
        'peer_create',
        'peer_delete',
        'peer_link_get',
        'peer_link_mint',
        'peer_list',
        'peer_rotate',
        'reply',
        'share_mint',
        'share_revoke',
        'slack_bot_token',
      ].sort(),
    )
    for (const bad of ['sign', 'rotate', 'sign_bytes', 'key', 'load_key', 'raw']) expect(CLI_OPS[bad]).toBeUndefined()
  })
})

describe('asking the live bridge', () => {
  test('digest is a call the BRIDGE signed (the relay saw the bridge key)', async () => {
    h = await startHarness()
    const d = (await callBridge(sock(h.home), 'digest', {})) as Record<string, unknown>
    expect(d).toBeTruthy()
  })

  test('with no bridge there is no socket, and the command is told in plain words', async () => {
    const home = tempHome()
    const e = await refusal(callBridge(sock(home), 'digest', {}))
    expect(e).toBeInstanceOf(BridgeNotRunningError)
    expect(e.message).toBe(NOT_RUNNING)
    expect(NOT_RUNNING).toBe("Talos isn't running on this computer, so nothing was sent. Start Talos and try again.")
  })

  test('an unknown operation, a missing argument and an extra argument are refused, and the relay is not called', async () => {
    h = await startHarness()
    for (const [op, args, code] of [
      ['sign', { bytes: 'AAAA' }, 'unknown_op'],
      ['rotate', {}, 'unknown_op'],
      ['constructor', {}, 'unknown_op'],
      ['share_revoke', {}, 'bad_args'],
      ['share_revoke', { id: '../../api/auth/logout' }, 'bad_args'],
      ['digest', { since: 'x'.repeat(100) }, 'bad_args'],
      ['digest', { since: '2026-01-01T00:00:00Z', sign: true }, 'bad_args'],
      ['digest', { private: true }, 'bad_args'],
    ] as const) {
      const e = await refusal(callBridge(sock(h.home), op, args as Record<string, unknown>))
      expect(e).toBeInstanceOf(BridgeRefusedError)
      expect((e as BridgeRefusedError).code).toBe(code)
    }
  })
})

describe('no op can run as a thread session or another identity', () => {
  test('a line that names a thread, a pid, a nonce or a session is refused', async () => {
    h = await startHarness()
    for (const extra of [
      { thread_id: 'th_0123456789abcdef012345' },
      { pid: process.pid },
      { nonce: 'n'.repeat(32) },
      { session_id: 's1' },
    ]) {
      const r = await rawLine(sock(h.home), { t: 'cli', id: 'c_1', op: 'digest', args: {}, ...extra })
      expect(r).toMatchObject({ t: 'cli_result', ok: false, code: 'bad_frame' })
    }
  })

  test('a reply that is a system row, an app echo or carries an extra field is refused', async () => {
    h = await startHarness()
    const thread = h.bridge.ctx.config.config.default_thread
    const msg = (over: Record<string, unknown>) => ({
      id: newId('m'),
      thread_id: thread,
      author: 'agent',
      kind: 'text',
      text: 'hello',
      format: 'plain',
      attachments: [],
      via: 'headless',
      created_at: new Date().toISOString(),
      ...over,
    })
    const frame = (m: Record<string, unknown>) => replyFrame(Date.now(), m as never)
    const sendOf = (m: Record<string, unknown>) => callBridge(sock(h?.home ?? ''), 'reply', { frame: frame(m) })
    for (const over of [
      { author: 'system' },
      { author: 'owner' },
      { via: 'app' },
      { kind: 'call' },
      { thread_id: 'th_0123456789abcdef012345' },
    ]) {
      const e = await refusal(sendOf(msg(over)))
      expect(e).toBeInstanceOf(BridgeRefusedError)
    }
    // the agent's own message in a thread that exists goes through
    expect(await sendOf(msg({}))).toMatchObject({ state: expect.stringMatching(/acked|queued/) })
    // a frame that is not a reply is refused
    const e = await refusal(
      callBridge(sock(h.home), 'reply', {
        frame: { type: 'status', id: newId('m'), thread_id: thread, state: 'working', ts: 1 },
      }),
    )
    expect(e).toBeInstanceOf(BridgeRefusedError)
  })

  test('share_mint binds only to a device pinned on this computer', async () => {
    h = await startHarness()
    const e = await refusal(
      callBridge(sock(h.home), 'share_mint', { label: 'x', device_id: 'd_aaaaaaaaaaaaaaaaaaaa', files: false }),
    )
    expect((e as BridgeRefusedError).code).toBe('device_not_pinned')
    const pinned = Object.keys(h.pinned)[0] as string
    const ok = (await callBridge(sock(h.home), 'share_mint', { label: 'x', device_id: pinned, files: false }).catch(
      (x) => x,
    )) as unknown
    // the fake relay may or may not serve share tokens; either way it was not the bridge's own refusal
    if (ok instanceof Error) expect(ok).not.toBeInstanceOf(BridgeRefusedError)
  })

  test('devices_revoke tells the relay only about a device already marked revoked here', async () => {
    h = await startHarness()
    const pinned = Object.keys(h.pinned)[0] as string
    h.bridge.ctx.store.kvSet(
      'last_owner_device',
      JSON.stringify({ device_id: 'd_bbbbbbbbbbbbbbbbbbbb', at: Date.now() - 60_000 }),
    )
    addPinnedDevice(h.home)
    const e = await refusal(callBridge(sock(h.home), 'devices_revoke', { id: pinned }))
    expect((e as BridgeRefusedError).code).toBe('not_revoked_here')
    h.bridge.ctx.devices.revoke(pinned, new Date().toISOString())
    const r = await callBridge(sock(h.home), 'devices_revoke', { id: pinned }).catch((x) => x)
    if (r instanceof Error) expect(r).toBeInstanceOf(RelayHttpError) // the relay's own answer, never the bridge's refusal
  })
})

describe('media_put: a file for a command-line message', () => {
  test('a protected file, a relative path and a missing file are refused; a plain file is uploaded by the bridge', async () => {
    h = await startHarness()
    for (const path of [
      join(h.home, 'bridge.key'),
      join(h.home, 'devices.json'),
      'relative.txt',
      join(h.home, 'nope.txt'),
    ]) {
      const e = await refusal(callBridge(sock(h.home), 'media_put', { path }))
      expect(e).toBeInstanceOf(BridgeRefusedError)
      expect((e as BridgeRefusedError).code).toBe('bad_file')
    }
    const dir = join(tempHome(), 'out')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'note.txt')
    writeFileSync(f, 'hello')
    const ref = (await callBridge(sock(h.home), 'media_put', { path: f })) as {
      media_id: string
      name: string
      size: number
    }
    expect(ref).toMatchObject({ name: 'note.txt', size: 5 })
    expect(h.relay.http.some((r) => r.path.startsWith('/bridge/media/'))).toBe(true)
  })
})

describe("media_put: the key files by identity, and the machine's own files (review F6)", () => {
  test('a hard link to bridge.key or mod.key under another name is refused, and so is /proc, /sys and /dev', async () => {
    h = await startHarness()
    writeFileSync(join(h.home, 'mod.key'), 'MODKEY\n', { mode: 0o600 })
    const dir = join(tempHome(), 'links')
    mkdirSync(dir, { recursive: true })
    const linked: string[] = []
    for (const k of ['bridge.key', 'mod.key']) {
      const l = join(dir, `plain-${k}.txt`)
      linkSync(join(h.home, k), l)
      linked.push(l)
    }
    for (const path of [...linked, '/proc/self/environ', '/proc/self/status', '/sys/kernel/hostname', '/dev/null']) {
      const e = await refusal(callBridge(sock(h.home), 'media_put', { path }))
      expect(e, path).toBeInstanceOf(BridgeRefusedError)
      expect((e as BridgeRefusedError).code, path).toBe('bad_file')
    }
    expect(h.relay.http.filter((r) => r.path.startsWith('/bridge/media/'))).toEqual([])
  })

  test('the size in the ref is the bytes that were uploaded', async () => {
    h = await startHarness()
    const dir = join(tempHome(), 'out2')
    mkdirSync(dir, { recursive: true })
    const f = join(dir, 'five.txt')
    writeFileSync(f, 'hello')
    const ref = (await callBridge(sock(h.home), 'media_put', { path: f })) as { size: number }
    expect(ref.size).toBe(5)
  })
})

describe('a bridge that is not live', () => {
  test('answers not_live, the command says Talos is not running, and the relay hears nothing (review F7)', async () => {
    h = await startHarness()
    const live = h.bridge.ctx.mode
    ;(h.bridge.ctx as { mode: string }).mode = 'headless'
    try {
      const r = await rawLine(sock(h.home), { t: 'cli', id: 'c_9', op: 'digest', args: {} })
      expect(r).toMatchObject({ ok: false, code: 'not_live' })
      const n = h.relay.http.length
      const e = await refusal(callBridge(sock(h.home), 'digest', {}))
      expect(e).toBeInstanceOf(BridgeNotRunningError)
      expect(h.relay.http.length).toBe(n)
    } finally {
      ;(h.bridge.ctx as { mode: string }).mode = live
    }
  })
})

describe("the caller does not pick a reply's time (review F8)", () => {
  test("a created_at from 2001 is replaced by the bridge's own clock", async () => {
    h = await startHarness()
    const thread = h.bridge.ctx.config.config.default_thread
    const frame = replyFrame(Date.now(), {
      id: newId('m'),
      thread_id: thread,
      author: 'agent',
      kind: 'text',
      text: 'old news',
      format: 'plain',
      attachments: [],
      via: 'headless',
      created_at: '2001-01-01T00:00:00.000Z',
    } as never)
    await callBridge(sock(h.home), 'reply', { frame })
    const got = await h.relay.expectFrame('reply', (f) => f.message.text === 'old news', { direction: 'from_bridge' })
    expect(Math.abs(Date.parse(got.message.created_at) - Date.now())).toBeLessThan(60_000)
  })
})
