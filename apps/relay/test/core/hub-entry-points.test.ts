import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DIRECTION_TYPES, OWNER_FRAME_TYPES, WS_CLOSE } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { type Replay, START_ISO, sent, startReplay, uid } from './hub-harness.ts'

vi.setConfig({ testTimeout: 60_000 })

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve(`@talos-app/protocol/fixtures/frames/${name}.json`)), 'utf8'),
  )

/** The fixture of a frame type with a fresh id, so two sends never share one. */
const fresh = (type: string, extra: Record<string, unknown> = {}) => ({
  ...fixture(type),
  id: uid(),
  ts: START_ISO,
  ...extra,
})

const NOT_ENTRY = new Set(['hello', 'ping', 'pong', 'error'])
const appTypes = DIRECTION_TYPES.app_to_relay.filter((t) => !NOT_ENTRY.has(t))
const bridgeTypes = DIRECTION_TYPES.bridge_to_relay.filter((t) => !NOT_ENTRY.has(t))
const bridgeOnly = bridgeTypes.filter((t) => !appTypes.includes(t))
const appOnly = appTypes.filter((t) => !bridgeTypes.includes(t))
/** What an unpinned (pairing) socket may still send. */
const PAIRING_IN = ['visibility']

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

type Sock = ReturnType<Replay['app']>
const errors = (r: Replay, name: string, from = 0) => sent(r, name, from).filter((f) => f.type === 'error')
/** One app frame at a time with the fake clock moved on, so the socket's rate bucket (30/s) never decides the outcome. */
const appSend = async (r: Replay, s: Sock, f: Record<string, unknown> | string) => {
  r.clock.advance(100)
  await r.appSend(s, f)
}
/** Nothing durable changed and nothing is waiting for the Mac. */
const untouched = (r: Replay, seq: number) => {
  expect(r.relay.runtime.store.maxSeq()).toBe(seq)
  expect(r.relay.runtime.store.outboxDepth()).toBe(0)
}

describe('hub entry points, app socket', () => {
  it('before hello, any frame but the hello closes the socket 4401 and stores nothing', async () => {
    rp = await startReplay()
    const mac = await rp.bridge('bridge')
    const seq = rp.relay.runtime.store.maxSeq()
    for (const type of appTypes) {
      const s = rp.app(`pre-${type}`)
      await appSend(rp, s, fresh(type))
      expect(s.conn.closed?.code, type).toBe(WS_CLOSE.UNAUTHORIZED)
      // the pre-hello gate's own close carries no reason; 'device_changed' would be the hello check running on a non-hello
      expect(s.conn.closed?.reason, type).toBeUndefined()
    }
    // Only an older window that got through hello holds the total thread limit.
    const [cfg, threads] = [DEFAULT_AGENT_CONFIG, [...DEFAULT_AGENT_CONFIG.threads]]
    for (let i = threads.length; i < 41; i++)
      threads.push({ ...threads[0]!, id: `old_${i}`, name: `Old ${i}`, archived: true, kind: 'agent' })
    await rp.bridgeSend(mac, fresh('config.sync', { config: { ...cfg, threads }, rev: cfg.rev }))
    const ok = rp.app('control')
    await rp.hello(ok, { client: { version: '0.1.36', standalone: false, platform: 'web' } })
    expect(sent(rp, 'control').find((f) => f.type === 'ready')?.threads).toHaveLength(41)
    const old = rp.app('old')
    await rp.hello(old, { client: { version: '0.1.35', standalone: false, platform: 'web' } })
    const ready = sent(rp, 'old').find((f) => f.type === 'ready')
    expect(ready?.threads).toHaveLength(40)
    expect(ready?.agent_config).toMatchObject({ threads: ready?.threads })
    const patch = fresh('config.patch', { patch: { threads: ready?.threads }, device_id: rp.device.deviceId })
    await appSend(rp, old, patch)
    expect(errors(rp, 'old').at(-1)?.message).toMatch(/^Reload this window/)
    expect(sent(rp, 'bridge').at(-1)?.legacy_threads).toBe(true)
    old.at.onClose()
    expect(sent(rp, 'bridge').at(-1)?.legacy_threads).toBe(false)
    untouched(rp, seq + 1)
    // The control's barrier ping led the beat. Only the bridge gets a ping until the viewer goes quiet.
    rp.clock.advance(25_000)
    expect(sent(rp, 'control').some((f) => f.type === 'ping')).toBe(false)
    expect(sent(rp, 'bridge').at(-1)).toMatchObject({ type: 'ping', server_seq: seq + 1 })
    rp.clock.advance(20_000)
    expect(sent(rp, 'control').at(-1)?.type).toBe('ping')
  })

  it("a hello from a device other than the session's closes it 4401 device_changed", async () => {
    rp = await startReplay()
    const s = rp.app('stale-tab', { deviceId: 'd_otherdevice' })
    await rp.hello(s)
    expect(s.conn.closed).toEqual({ code: WS_CLOSE.UNAUTHORIZED, reason: 'device_changed' })
  })

  it('a device the Mac has not pinned is refused every frame but the pairing ones, and nothing is stored or forwarded', async () => {
    rp = await startReplay()
    await rp.bridge('bridge')
    const s = rp.app('unpinned', { pinned: false })
    await rp.hello(s)
    const seq = rp.relay.runtime.store.maxSeq()
    for (const type of appTypes.filter((t) => !PAIRING_IN.includes(t))) {
      const from = rp.log.length
      await appSend(rp, s, fresh(type))
      const codes = errors(rp, 'unpinned', from).map((x) => x.code)
      expect(codes, type).toEqual(['device_not_pinned'])
    }
    expect(s.conn.closed).toBeNull()
    untouched(rp, seq)
    // control: a pairing frame is not refused
    const from = rp.log.length
    await rp.appSend(s, fresh('visibility'))
    expect(errors(rp, 'unpinned', from)).toEqual([])
  })

  it('a frame signed by a device other than the session is refused as unauthorized, for every signed frame type', async () => {
    rp = await startReplay()
    await rp.bridge('bridge')
    const s = rp.app('app')
    await rp.hello(s)
    const seq = rp.relay.runtime.store.maxSeq()
    // The fixtures carry the protocol's test device, never this session's device.
    const signedTypes = appTypes.filter((t) => (OWNER_FRAME_TYPES as readonly string[]).includes(t))
    for (const type of signedTypes) {
      const from = rp.log.length
      await appSend(rp, s, fresh(type))
      const codes = errors(rp, 'app', from).map((x) => x.code)
      if (type === 'thread.warm' || type === 'session.spawn') {
        expect(
          sent(rp, 'bridge', from).filter((f) => f.type === type),
          type,
        ).toEqual([])
      } else {
        expect(codes, type).toEqual(['unauthorized'])
      }
    }
    untouched(rp, seq)
    // control: the same frame signed by the session's own device gets past that check
    const good = await rp.signed(
      fresh('message', { thread_id: 'general', client_msg_id: uid('m_'), text: 'hi', attachments: [] }),
    )
    const from = rp.log.length
    await rp.appSend(s, good)
    expect(errors(rp, 'app', from)).toEqual([])
    expect(rp.relay.runtime.store.getEventBySeq(seq + 1)).toMatchObject({ id: good.id, relay: { seq: seq + 1 } })
  })

  it('a frame only the Mac may send is refused from an app, and the app can still use its socket after', async () => {
    rp = await startReplay()
    const bridge = await rp.bridge('bridge')
    const s = rp.app('app')
    await rp.hello(s)
    const seq = rp.relay.runtime.store.maxSeq()
    const heard = rp.log.length
    for (const type of bridgeOnly) {
      const from = rp.log.length
      await appSend(rp, s, fresh(type))
      expect(
        errors(rp, 'app', from).map((x) => x.code),
        type,
      ).toEqual(['bad_frame'])
    }
    untouched(rp, seq)
    // nothing an app sent as a Mac frame was passed on to the apps either
    expect(sent(rp, 'app', heard).filter((f) => f.type !== 'error' && f.type !== 'ping')).toEqual([]) // the relay's keep-alive ping may land here
    expect(s.conn.closed).toBeNull()
    expect(bridge.conn.closed).toBeNull()
    // control: the same kind of frame from the Mac itself is stored
    await rp.bridgeSend(bridge, fresh('thread.read'))
    await rp.bridgeSend(
      bridge,
      fresh('reply', {
        message: { ...(fixture('reply').message as object), id: uid('m_'), thread_id: 'general' },
      }),
    )
    expect(rp.relay.runtime.store.maxSeq()).toBeGreaterThan(seq)
  })
})

describe('hub entry points, bridge socket', () => {
  it('a frame only an app may send is refused from the Mac, and nothing reaches the apps', async () => {
    rp = await startReplay()
    const bridge = await rp.bridge('bridge')
    const app = rp.app('app')
    await rp.hello(app)
    const seq = rp.relay.runtime.store.maxSeq()
    const heard = rp.log.length
    for (const type of appOnly) {
      const from = rp.log.length
      await rp.bridgeSend(bridge, fresh(type))
      expect(
        errors(rp, 'bridge', from).map((x) => x.code),
        type,
      ).toEqual(['bad_frame'])
    }
    expect(rp.relay.runtime.store.maxSeq()).toBe(seq)
    expect(sent(rp, 'app', heard)).toEqual([])
    expect(bridge.conn.closed).toBeNull()
  })
})
