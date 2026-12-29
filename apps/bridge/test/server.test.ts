// The real MCP server process (src/server.ts) driven over stdio by the testkit's FakeClaude.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { JwkP256T } from '@talos-app/protocol'
import { FakeApp, FakeClaude, FakeRelay, loadExampleConfig, sleep, t, waitFor } from '@talos-app/testkit'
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
    initialize?: Promise<void>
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
    cwd: BRIDGE_DIR,
    autoReply: false,
    env: {
      TALOS_APP_HOME: home,
      TALOS_APP_RELAY_URL: relay.httpUrl,
      TALOS_APP_BRIDGE: opts.live === false ? '0' : '1', // never inherit the developer's shell
      TALOS_APP_POLL_MS: '300', // test builds only: the real 10 s poll would make these tests sleep for half a minute
      ...opts.env,
    },
  })
  if (opts.initialize) {
    // Claude Code sits on the dev-channel dialog: hold the `initialize` request back
    const transport = (claude as unknown as { transport: { send(m: { method?: string }, o?: unknown): Promise<void> } })
      .transport
    const send = transport.send.bind(transport)
    transport.send = async (m, o) => {
      if (m.method === 'initialize') await opts.initialize
      return send(m, o)
    }
  }
  const started = claude.start()
  if (!opts.initialize) await started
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
      let resume = () => {}
      const initialize = new Promise<void>((resolve) => {
        resume = resolve
      })
      const r = await rig({ initialize })
      const sent = await r.app.sendMessage('general', 'sent while the dialog was open')
      await sleep(t(1500)) // timing-ok: negative window: a bridge that did not wait for initialize would be on the relay by now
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
      resume()
      await r.started
      await r.claude.waitForNotification((n) => n.content.includes('sent while the dialog was open'), 8000)
      await waitFor(early, 5000, 'consumed ack after the notification')
    },
    t(60_000),
  )

  test('a worker never declares the permission capability, even with the relay on', async () => {
    const r = await rig({ live: false, permissionRelay: true, env: { TALOS_APP_WORKER_THREAD: 'general' } })
    expect(r.claude.serverCapabilities?.experimental ?? {}).not.toHaveProperty('claude/channel/permission')
  })

  test(
    'a second live bridge in the SAME home stops the first one through the PID file',
    async () => {
      const r = await rig()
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
    'an extra server under a running SDK supervisor stays headless: no bridge.pid, no relay socket',
    async () => {
      const r = await rig({ env: SDK_ENV, before: heldLock })
      const res = await r.claude.callTool('list_threads')
      expect(res.isError).toBeFalsy()
      await sleep(t(300)) // timing-ok: negative window: a live bridge would have written bridge.pid and connected by now
      expect(existsSync(join(r.home, 'bridge.pid'))).toBe(false)
      expect(r.relay.bridgeConnected).toBe(false)
    },
    t(35_000),
  )
})
