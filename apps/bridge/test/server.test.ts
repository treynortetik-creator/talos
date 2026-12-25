// The real MCP server process (src/server.ts) driven over stdio by the testkit's FakeClaude.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ChannelMeta, type JwkP256T } from '@talos-app/protocol'
import { FakeApp, FakeClaude, FakeRelay, loadExampleConfig, sleep, t, waitFor } from '@talos-app/testkit'
import { RELAY_RESTART_NOTICE } from '../src/bridge.ts'
import { readGoodStarts } from '../src/good-starts.ts'
import { processStartTime } from '../src/proc-identity.ts'
import { BRIDGE_UP_MS, stopRelay, tempHome } from './helpers.ts'

// the waits of one test (the process start, the relay, the exit) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

const BRIDGE_DIR = resolve(import.meta.dir, '..')

type Rig = { relay: FakeRelay; app: FakeApp; claude: FakeClaude; home: string; stop(): Promise<void> }
const rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop()
})

async function rig(
  opts: {
    live?: boolean
    permissionRelay?: boolean
    env?: Record<string, string>
    autoReply?: boolean
    delayInitMs?: number
    cwd?: string
    /** runs before the server starts: lets a test seed the home (a supervisor lock) */
    before?: (home: string) => void
  } = {},
): Promise<Rig & { started: Promise<unknown> }> {
  const relay = await new FakeRelay().start()
  const home = tempHome('talos-server-')
  mkdirSync(home, { recursive: true })
  const cfg = {
    ...loadExampleConfig('default'),
    ...(opts.permissionRelay === undefined ? {} : { permission_relay: opts.permissionRelay }),
  }
  writeFileSync(join(home, 'config.json'), JSON.stringify(cfg), { mode: 0o600 })
  writeFileSync(
    join(home, 'bridge.key'),
    JSON.stringify({
      v: 1,
      pkcs8: relay.bridgeKey.privateKeyPkcs8B64,
      public: relay.bridgeKey.publicKeyB64,
      key_id: relay.bridgeKey.keyId,
    }),
    { mode: 0o600 },
  )
  opts.before?.(home)
  const app = new FakeApp({ relayWs: relay.wsBase })
  await app.connect()
  const pinned: Record<string, JwkP256T> = { [app.device.deviceId]: app.device.publicJwk }
  writeFileSync(
    join(home, 'devices.json'),
    JSON.stringify({
      version: 1,
      devices: Object.entries(pinned).map(([id, jwk]) => ({ id, name: 'Test', pubkey_jwk: jwk })),
    }),
    { mode: 0o600 },
  )
  const claude = new FakeClaude({
    command: 'bun',
    args: ['run', join(BRIDGE_DIR, 'src', 'server.ts')],
    cwd: opts.cwd ?? BRIDGE_DIR,
    autoReply: opts.autoReply ?? false,
    env: {
      TALOS_APP_HOME: home,
      TALOS_APP_RELAY_URL: relay.httpUrl,
      TALOS_APP_BRIDGE: opts.live === false ? '0' : '1', // never inherit the developer's shell
      TALOS_APP_POLL_MS: '300', // test builds only: the real 10 s poll would make these tests sleep for half a minute
      ...opts.env,
    },
  })
  if (opts.delayInitMs) {
    // Claude Code sits on the dev-channel dialog: hold the `initialize` request back
    const transport = (claude as unknown as { transport: { send(m: { method?: string }, o?: unknown): Promise<void> } })
      .transport
    const send = transport.send.bind(transport)
    transport.send = async (m, o) => {
      if (m.method === 'initialize') await sleep(opts.delayInitMs as number)
      return send(m, o)
    }
  }
  const started = claude.start()
  if (!opts.delayInitMs) await started
  const r: Rig & { started: Promise<unknown> } = {
    started,
    relay,
    app,
    claude,
    home,
    async stop() {
      await claude.stop().catch(() => {})
      await app.close()
      await stopRelay(relay)
    },
  }
  rigs.push(r)
  return r
}

describe('stdio server', () => {
  test(
    'F5: with a delayed MCP initialize the bridge stays off the relay, then replays the backlog and acks consumed only afterwards',
    async () => {
      const r = await rig({ delayInitMs: t(2500) })
      const sent = await r.app.sendMessage('general', 'sent while the dialog was open')
      await sleep(1200) // timing-ok: negative window: the bridge stays off the relay while initialize is delayed (the delay is t(2500), longer)
      expect(r.relay.bridgeConnected).toBe(false)
      expect(r.claude.notifications).toHaveLength(0)
      const early = () =>
        r.relay.frames.some(
          (f) =>
            f.direction === 'from_bridge' &&
            f.frame.type === 'ack' &&
            (f.frame as { ref?: string; stage?: string }).ref === sent.id &&
            (f.frame as { stage?: string }).stage === 'consumed',
        )
      expect(early()).toBe(false)
      await r.started
      const note = await r.claude.waitForNotification((n) => n.content.includes('sent while the dialog was open'), 8000)
      expect(note.meta.kind).toBeDefined()
      await waitFor(early, 5000, 'consumed ack after the notification')
    },
    t(60_000),
  )

  test('a saved permission_relay false keeps the permission capability off', async () => {
    const r = await rig({ permissionRelay: false })
    expect(r.claude.serverCapabilities?.experimental).toHaveProperty('claude/channel')
    expect(r.claude.serverCapabilities?.experimental).not.toHaveProperty('claude/channel/permission')
  })

  // 2026-11-03: the owner turned tool-prompt cards on while the session ran. The app said On, but Claude Code only sends
  // prompts to a server that declared the capability at start, so no card could ever come. The truth must be visible.
  const NOTICE = RELAY_RESTART_NOTICE
  const noticeCount = (r: Rig) =>
    r.relay.frames.filter(
      (f) =>
        f.direction === 'from_bridge' &&
        f.raw.type === 'reply' &&
        (f.raw as { message?: { text?: string } }).message?.text === NOTICE,
    ).length
  const flipRelay = (r: Rig, on: boolean) => {
    const path = join(r.home, 'config.json')
    const cfg = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...cfg, permission_relay: on, rev: (cfg.rev ?? 0) + 1 }), { mode: 0o600 })
  }
  const statusOf = (r: Rig) => JSON.parse(readFileSync(join(r.home, 'status.json'), 'utf8')) as Record<string, unknown>

  test(
    'relay turned on after start: status says configured true / declared false, and the owner gets one notice',
    async () => {
      const r = await rig({ permissionRelay: false })
      await r.relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: BRIDGE_UP_MS })
      await waitFor(() => existsSync(join(r.home, 'status.json')), 5000, 'status file')
      expect(statusOf(r).permission_relay_declared).toBe(false)
      expect(noticeCount(r)).toBe(0)
      flipRelay(r, true)
      await waitFor(() => statusOf(r).permission_relay === true, 5000, 'configured true in status')
      expect(statusOf(r).permission_relay_declared).toBe(false)
      await waitFor(() => noticeCount(r) >= 1, 5000, 'restart notice')
      await sleep(1500) // timing-ok: negative window: five or more further polls at 300 ms, still one notice
      expect(noticeCount(r)).toBe(1)
      // the beat the app reads carries the same truth
      const beat = [...r.relay.frames]
        .reverse()
        .find((f) => f.direction === 'from_bridge' && f.raw.type === 'health.beat')
      expect(beat).toBeDefined()
      const sent = (beat?.raw.beat ?? {}) as { permission_relay_declared?: boolean }
      expect(sent.permission_relay_declared).toBe(false)
    },
    t(75_000),
  )

  test(
    'relay on at start: declared true, no notice; turned off live it is off at once',
    async () => {
      const r = await rig({ permissionRelay: true })
      await r.relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: BRIDGE_UP_MS })
      await waitFor(() => existsSync(join(r.home, 'status.json')), 5000, 'status file')
      expect(statusOf(r).permission_relay).toBe(true)
      expect(statusOf(r).permission_relay_declared).toBe(true)
      await sleep(1500) // timing-ok: negative window: a relay that was on at start raises no notice
      expect(noticeCount(r)).toBe(0)
      flipRelay(r, false)
      await waitFor(() => statusOf(r).permission_relay === false, 5000, 'configured false in status')
      expect(statusOf(r).permission_relay_declared).toBe(true)
      expect(noticeCount(r)).toBe(0)
    },
    t(60_000),
  )

  test('a worker never declares the permission capability, even with the relay on', async () => {
    const r = await rig({ live: false, permissionRelay: true, env: { TALOS_APP_WORKER_THREAD: 'general' } })
    expect(r.claude.serverCapabilities?.experimental ?? {}).not.toHaveProperty('claude/channel/permission')
  })

  // The recorder only writes for a clean checkout (the code that runs must be a commit), so a developer's edited tree skips this.
  const gitOut = (...a: string[]) =>
    Bun.spawnSync(['git', ...a], { cwd: BRIDGE_DIR, stdout: 'pipe' })
      .stdout.toString()
      .trim()
  // (a worktree, whose .git is a file, is not a plain clone: the recorder writes nothing there either)
  const plainClone = lstatSync(join(BRIDGE_DIR, '..', '..', '.git'), { throwIfNoEntry: false })?.isDirectory() === true
  test.skipIf(
    !plainClone || gitOut('status', '--porcelain', '--untracked-files=no') !== '' || gitOut('rev-parse', 'HEAD') === '',
  )(
    'writes good-starts.json with its own commit once the relay is ready, for talos-app rollback',
    async () => {
      const r = await rig()
      await waitFor(() => readGoodStarts(join(r.home, 'good-starts.json')).length > 0, 8000, 'good-starts.json')
      expect(readGoodStarts(join(r.home, 'good-starts.json'))[0]?.commit).toBe(gitOut('rev-parse', 'HEAD'))
    },
    t(40_000),
  )

  // real `bun run src/server.ts` + MCP initialize + relay round trip: process starts, not a hang; the bridge-wide 30 s budget (package.json test script) covers a loaded box
  test(
    'round trip: a signed message becomes a channel notification, reply goes back, and meta passes ChannelMeta',
    async () => {
      const r = await rig({ autoReply: true })
      await r.relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: BRIDGE_UP_MS })
      await r.app.sendMessage('general', 'hello over stdio')
      const n = await r.claude.waitForNotification((x) => x.meta.kind === 'text')
      expect(n.content).toBe('hello over stdio')
      const meta = ChannelMeta.parse(n.meta)
      expect(meta.trust).toBe('owner')
      expect(meta.chat_id).toBe('general')
      const reply = await r.relay.expectFrame('reply', (f) => f.message.text === 'ack: hello over stdio', {
        direction: 'from_bridge',
      })
      expect(reply.message.thread_id).toBe('general')
    },
    t(45_000),
  )

  test(
    'writes a PID file in live mode and removes it, plus exits, when stdin closes',
    async () => {
      const r = await rig()
      await r.relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: BRIDGE_UP_MS })
      const pidFile = join(r.home, 'bridge.pid')
      const rec = JSON.parse(readFileSync(pidFile, 'utf8'))
      expect(rec.instance).toMatch(/^[0-9a-f]{16}$/)
      expect(rec.started_at.length).toBeGreaterThan(10)
      expect(() => process.kill(rec.pid, 0)).not.toThrow()
      await r.claude.stop() // closes stdin
      await waitFor(() => !existsSync(pidFile), 5000, 'pid file removed')
      await waitFor(
        () => {
          try {
            process.kill(rec.pid, 0)
            return false
          } catch {
            return true
          }
        },
        5000,
        'process gone',
      )
      await waitFor(() => !r.relay.bridgeConnected, 3000, 'socket closed')
    },
    t(65_000),
  )

  test(
    'a second live bridge in the SAME home stops the first one through the PID file',
    async () => {
      const r = await rig({ autoReply: false })
      await r.relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: BRIDGE_UP_MS })
      const first = JSON.parse(readFileSync(join(r.home, 'bridge.pid'), 'utf8'))
      const second = await new FakeClaude({
        command: 'bun',
        args: ['run', join(BRIDGE_DIR, 'src', 'server.ts')],
        cwd: BRIDGE_DIR,
        env: { TALOS_APP_HOME: r.home, TALOS_APP_RELAY_URL: r.relay.httpUrl, TALOS_APP_BRIDGE: '1' },
      }).start()
      try {
        await waitFor(
          () => {
            try {
              process.kill(first.pid, 0)
              return false
            } catch {
              return true
            }
          },
          8000,
          'first bridge stopped',
        )
        await waitFor(
          () => JSON.parse(readFileSync(join(r.home, 'bridge.pid'), 'utf8')).pid !== first.pid,
          5000,
          'pid file replaced',
        )
      } finally {
        await second.stop().catch(() => {})
      }
    },
    t(65_000),
  )

  // #733: a claude that Main's own tools start loads the project .mcp.json, and its talos-app server inherits Main's
  // TALOS_APP_BRIDGE=1 and TALOS_APP_MAIN_RUNTIME=sdk. It must not take the live bridge from the supervisor's.
  const SDK_ENV = { TALOS_APP_MAIN_RUNTIME: 'sdk' }
  const heldLock = (home: string) =>
    writeFileSync(
      join(home, 'supervisor.lock'),
      JSON.stringify({ pid: process.pid, start: processStartTime(process.pid) }),
    )

  test(
    'an extra server under a running SDK supervisor stays headless: no bridge.pid, no relay socket, a log line says why',
    async () => {
      const r = await rig({ env: SDK_ENV, before: heldLock })
      const res = await r.claude.callTool('list_threads')
      expect(res.isError).toBeFalsy()
      await sleep(t(300)) // timing-ok: negative window: a live bridge would have written bridge.pid and connected by now
      expect(existsSync(join(r.home, 'bridge.pid'))).toBe(false)
      expect(r.relay.bridgeConnected).toBe(false)
      const log = readFileSync(join(r.home, 'bridge.log'), 'utf8')
      expect(log).toContain('the supervisor hosts the live bridge')
      expect(log).toContain('"mode":"headless"')
    },
    t(35_000),
  )
})
