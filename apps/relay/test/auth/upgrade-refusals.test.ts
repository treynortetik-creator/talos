// A websocket upgrade the relay refuses (403 foreign Origin, 401 no cookie, 429 over the /bridge upgrade budget), answered by a
// TCP reset from the client (what a dropped phone does), must not crash the relay: an unhandled 'error' on the raw socket once
// killed the whole process. No credentials are needed. Ports the old browser-lane spec bughunt-crash (BUG D1 to D3), here
// against the real relay in-process: an uncaught exception would surface as an uncaughtException on this process.
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

const ORIGIN = 'https://relay.example.com'

let relay: RunningRelay
let dir: string
let uncaught: unknown[]
const onUncaught = (e: unknown) => uncaught.push(e)

beforeEach(async () => {
  uncaught = []
  process.on('uncaughtException', onUncaught)
  dir = mkdtempSync(join(tmpdir(), 'talos-crash-'))
  relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'development', // the production auth module (test-auth is refused outside NODE_ENV=test)
      DATA_DIR: dir,
      PUBLIC_ORIGIN: ORIGIN,
      RP_ID: 'relay.example.com',
      DATA_KEY: TEST_DATA_KEY,
      TRUST_PROXY_HOPS: '1',
      LOG_LEVEL: 'silent',
    }),
    host: '127.0.0.1',
    port: 0,
    transport: new NoopTransport(),
  })
})
afterEach(async () => {
  process.off('uncaughtException', onUncaught)
  await relay.stop()
  resetAuthImplementation()
  rmSync(dir, { recursive: true, force: true })
})

/** Sends a raw upgrade request, reads the status line, then resets the TCP connection. */
function refusedUpgradeThenReset(path: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(relay.port, '127.0.0.1', () => {
      const extra = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('')
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: relay.example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
      )
    })
    s.once('data', (d) => {
      const line = d.toString().split('\r\n')[0] ?? ''
      s.resetAndDestroy()
      resolve(line)
    })
    s.on('error', () => {})
  })
}

async function stillServing(): Promise<boolean> {
  await new Promise((r) => setTimeout(r, t(300))) // a reset is noticed by the relay a moment after it
  try {
    return (await fetch(`http://127.0.0.1:${relay.port}/healthz`)).ok && uncaught.length === 0
  } catch {
    return false
  }
}

describe('a refused websocket upgrade followed by a TCP reset', () => {
  it('/ws with a foreign Origin: 403, and the relay keeps serving', async () => {
    const line = await refusedUpgradeThenReset('/ws', { Origin: 'https://evil.example' })
    expect(line).toContain('403')
    expect(await stillServing(), String(uncaught[0])).toBe(true)
  })

  it('/ws with no cookie: 401, and the relay keeps serving', async () => {
    const line = await refusedUpgradeThenReset('/ws', { Origin: ORIGIN })
    expect(line).toContain('401')
    expect(await stillServing(), String(uncaught[0])).toBe(true)
  })

  it('/bridge over its upgrade budget: 429 (a stranger needs no key to get there), and the relay keeps serving', async () => {
    let line = ''
    for (let i = 0; i < 12 && !line.includes('429'); i++) {
      line = await refusedUpgradeThenReset('/bridge', { 'X-Forwarded-For': '198.51.100.9' })
    }
    expect(line).toContain('429')
    expect(await stillServing(), String(uncaught[0])).toBe(true)
  })
})
