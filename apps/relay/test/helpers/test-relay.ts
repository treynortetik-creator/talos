import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateBridgeKey } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from './fake-services.ts'

/** A relay of its own on a free port, with a fake clock unless `real`; `stop` takes its data folder with it. */
export async function testRelay(prefix: string, real = false) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const clock: FakeClock = fakeClock('2026-11-01T20:00:00.000Z')
  const bridgeKey = await generateBridgeKey()
  const relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'development',
      DATA_DIR: dir,
      PUBLIC_ORIGIN: 'https://relay.example.com',
      RP_ID: 'relay.example.com',
      DATA_KEY: TEST_DATA_KEY,
      BRIDGE_PUBKEY: bridgeKey.publicKeyB64,
      LOG_LEVEL: 'silent',
    }),
    host: '127.0.0.1',
    port: 0,
    transport: new NoopTransport(),
    ...(real ? {} : { clock }),
  })
  const stop = async () => {
    await relay.stop()
    resetAuthImplementation()
    rmSync(dir, { recursive: true, force: true })
  }
  return { relay, clock, bridgeKey, stop }
}
