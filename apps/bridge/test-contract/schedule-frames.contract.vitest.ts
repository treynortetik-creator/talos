// defineScheduleFramesContract against the REAL bridge process (bun, stdio) with FakeRelay + FakeApp at the far end and the
// real Chronos CLI behind it (docs/SCHEDULES.md S9, WP-S1).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  defineScheduleFramesContract,
  FakeApp,
  FakeClaude,
  FakeRelay,
  loadExampleConfig,
  mkFrame,
  ownProgram,
} from '@talos-app/testkit'
import { ChronosBox, draft } from '../test/schedules/chronos-box.ts'
import { bridgeEnv, sweepAtEnd } from './bridge-env.ts'

const BRIDGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

defineScheduleFramesContract('real bridge (bun, stdio) + real Chronos', {
  async start() {
    const relay = await new FakeRelay().start()
    const app = new FakeApp({ relayWs: relay.wsBase })
    await app.connect()
    const box = new ChronosBox(new Date().toISOString())
    ownProgram(box.bin, readFileSync(`${box.bin}-body`, 'utf8')) // a real file in the test root: a link's real path is outside, refused
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    // created three days ago, so that whatever the hour one of yesterday's and today's 07:30 runs counts as missed
    box.create(draft(), new Date(Date.now() - 3 * 86_400_000).toISOString())
    // a second one of the same name, never paused: Chronos drops a paused job's misses, and the status check needs a named one
    box.create(draft({ id: 'second-digest' }), new Date(Date.now() - 3 * 86_400_000).toISOString())
    // the box folder is this bridge's test root: its home, HOME and Chronos are all inside it, and box.dispose() removes them together
    const root = box.dir
    sweepAtEnd(root)
    const home = join(root, 'bridge-home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'config.json'), JSON.stringify(loadExampleConfig('default')), { mode: 0o600 })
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
    writeFileSync(
      join(home, 'devices.json'),
      JSON.stringify({
        version: 1,
        devices: [{ id: app.device.deviceId, name: 'Contract device', pubkey_jwk: app.device.publicJwk }],
      }),
      { mode: 0o600 },
    )
    const claude = await new FakeClaude({
      command: 'bun',
      args: ['run', join(BRIDGE_DIR, 'src', 'server.ts')],
      cwd: BRIDGE_DIR,
      env: bridgeEnv(home, relay.httpUrl, root, { HOME: box.home, TALOS_APP_CHRONOS_BIN: box.bin }),
    }).start()
    await relay.rec.expectFrame('ready', () => true, { direction: 'to_bridge' })
    return {
      knownScheduleId: 'daily-digest',
      knownScheduleName: 'Daily Digest',
      knownPrompt: 'Summarise yesterday and post it.',
      threadId: 'general',
      sendOwner: async (frame) => {
        const signed = await app.sign({ ...mkFrame(String(frame.type)), ...frame })
        app.send(signed)
        return signed
      },
      sendUnsigned: async (frame) => {
        const f = { ...mkFrame(String(frame.type)), ...frame, device_id: app.device.deviceId, osig: 'A'.repeat(86) }
        app.send(f)
        return f
      },
      expect: (type, pred, timeoutMs) =>
        app.expectFrame(type as never, pred as never, { direction: 'in', timeoutMs }) as never,
      received: () => app.rec.frames.filter((r) => r.direction === 'in').map((r) => r.raw),
      stop: async () => {
        await claude.stop()
        await app.close()
        await relay.stop()
        box.dispose()
      },
    }
  },
})
