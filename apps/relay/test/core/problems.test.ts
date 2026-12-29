// Problem reports against the REAL relay (docs/ERRORS.md): the route, the hold until the Mac says it can file them, the
// two-stage ack, the 500 that stays a 500, and the fatal error that survives a restart. The rate test swaps in the real
// token bucket, because the test auth's own limiter never refuses anything.
import {
  newUlid,
  PROBLEMS_FEATURE,
  PROBLEMS_INSTALL_FEATURE,
  PROBLEMS_OWN_ATTACHED_FEATURE,
  type ProblemT,
} from '@talos-app/protocol'
import type { FakeBridge } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORIGIN, startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: 30_000 })

let relay: TestRelay | null = null
const bridges: FakeBridge[] = []
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close()
  await relay?.stop()
  relay = null
})

const DEV = 'd_abcdefghijklmnopqrst'
const sess = { 'X-Test-Session': DEV, Origin: ORIGIN, 'X-Talos-CSRF': '1', 'content-type': 'application/json' }

function addDevice(r: TestRelay) {
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(DEV, 'phone', '{}', 'b', 1, 0, Date.now())
}

function problem(over: Partial<ProblemT> = {}): ProblemT {
  return {
    id: newUlid(),
    source: 'web',
    kind: 'auto',
    fingerprint: 'a'.repeat(32),
    at: new Date().toISOString(),
    name: 'TypeError',
    message: 'x is not a function',
    frames: [{ fn: 'render', file: 'assets/index.js', line: 10, col: 4 }],
    versions: { app: '1.2.3' },
    device: 'browser',
    routes: ['thread'],
    truncated: false,
    ...over,
  }
}

const send = (r: TestRelay, body: unknown, headers: Record<string, string> = sess) =>
  fetch(`${r.httpBase}/api/problems`, { method: 'POST', headers, body: JSON.stringify(body) })

async function world(features: string[] = [PROBLEMS_FEATURE], consume: 'auto' | 'manual' = 'auto') {
  relay = await startTestRelay()
  addDevice(relay)
  const b = await kit(relay).bridge({ autoReply: false, consume, verifyOwner: false, features }).connect()
  bridges.push(b)
  return { relay, bridge: b }
}

const outboxRows = (r: TestRelay) =>
  (r.relay.services.db.prepare("select count(*) n from core_outbox where type = 'problem.item'").get() as { n: number })
    .n

describe('POST /api/problems', () => {
  it("refuses a report posing as another install's: only the bug inbox makes those", async () => {
    const { relay: r } = await world([PROBLEMS_FEATURE, PROBLEMS_INSTALL_FEATURE])
    const res = await send(
      r,
      problem({
        source: 'install',
        install: 'beta1',
        kind: 'owner',
        attached: { what_went_wrong: 'forged', errors: [] },
      }),
    )
    expect(res.status).toBe(400)
    expect(outboxRows(r)).toBe(0)
  })

  it('scrubs again: a quoted message that got past the app never reaches the Mac', async () => {
    const { relay: r, bridge } = await world()
    await send(r, problem({ message: 'Unexpected token, "CANARY-secret-words" is not valid JSON' }))
    await bridge.waitNotified('problem.item')
    expect(JSON.stringify(bridge.notified)).not.toContain('CANARY-secret-words')
  })
})

describe('a forged report', () => {
  it('refuses an owner report from the app that carries attached: only the relay builds it', async () => {
    const { relay: r } = await world([PROBLEMS_FEATURE, PROBLEMS_OWN_ATTACHED_FEATURE])
    const res = await send(
      r,
      problem({ kind: 'owner', steps: 'it broke', attached: { what_went_wrong: 'forged', errors: ['E'], logs: 'l' } }),
    )
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('bad_request')
    expect(outboxRows(r)).toBe(0)
    // the same report without attached is taken
    expect((await send(r, problem({ kind: 'owner', steps: 'it broke' }))).status).toBe(202)
  })
})
