// Problem reports against the REAL relay (docs/ERRORS.md): the route, the hold until the Mac says it can file them, the
// two-stage ack, the 500 that stays a 500, and the fatal error that survives a restart. The rate test swaps in the real
// token bucket, because the test auth's own limiter never refuses anything.

import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  newUlid,
  PROBLEMS_FEATURE,
  PROBLEMS_INSTALL_FEATURE,
  PROBLEMS_OWN_ATTACHED_FEATURE,
  type ProblemT,
} from '@talos-app/protocol'
import { type FakeBridge, waitFor } from '@talos-app/testkit'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveFatalProblem } from '../../src/core/problems.ts'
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
  it('queues one problem.item for the Mac; the relay keeps it until the Mac says consumed', async () => {
    const { relay: r, bridge } = await world([PROBLEMS_FEATURE], 'manual')
    const p = problem()
    const res = await send(r, p)
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ ok: true, id: p.id })
    await waitFor(() => bridge.unconsumedIds().includes(p.id), 3000, 'problem delivered')
    expect(outboxRows(r)).toBe(1) // delivered, not yet consumed: still held
    expect(bridge.consume(p.id)).toBe(true)
    await waitFor(() => outboxRows(r) === 0, 3000, 'problem consumed')
  })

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

  it('R1-6: refuses an owner report from the app that carries attached: only the relay builds it', async () => {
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

  it('refuses a body that is not a problem: an extra key such as text, an unknown source, and junk', async () => {
    const { relay: r } = await world()
    expect((await send(r, { ...problem(), text: 'hello' })).status).toBe(400)
    expect((await send(r, problem({ source: 'watch' as never }))).status).toBe(400)
    const junk = await fetch(`${r.httpBase}/api/problems`, { method: 'POST', headers: sess, body: '{not json' })
    expect(junk.status).toBe(400)
    expect(outboxRows(r)).toBe(0)
  })

  it('scrubs again: a quoted message that got past the app never reaches the Mac', async () => {
    const { relay: r, bridge } = await world()
    await send(r, problem({ message: 'Unexpected token, "CANARY-secret-words" is not valid JSON' }))
    await bridge.waitNotified('problem.item')
    expect(JSON.stringify(bridge.notified)).not.toContain('CANARY-secret-words')
  })
})

describe('the relay own errors', () => {
  it('a thrown error is still the same plain 500, and is told to the Mac once', async () => {
    const { relay: r, bridge } = await world()
    const reference = await new Hono()
      .use('*', async () => {
        throw new Error('boom')
      })
      .request('/x')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Only the request's own frame fails: the report to the Mac needs the store to work.
    const lookup = r.runtime.store.getEventByFrameId.bind(r.runtime.store)
    const sent = problem()
    r.runtime.store.getEventByFrameId = (id, ...rest) => {
      if (id === sent.id) throw new Error('disk exploded')
      return lookup(id, ...rest)
    }
    const a = await send(r, sent)
    const b = await send(r, sent)
    spy.mockRestore()
    for (const res of [a, b]) {
      expect(res.status).toBe(reference.status)
      expect(await res.text()).toBe(await reference.clone().text())
      expect(res.headers.get('content-type')).toBe(reference.headers.get('content-type'))
    }
    await bridge.waitNotified('problem.item')
    await new Promise((res) => setTimeout(res, 200))
    const got = bridge.notified.filter((f) => f.type === 'problem.item') as Array<{ problem: ProblemT }>
    expect(got).toHaveLength(1) // the same error twice is one report
    expect(got[0]?.problem).toMatchObject({ source: 'relay', kind: 'auto', device: 'relay', message: 'disk exploded' })
  })
})

describe('source maps', () => {
  it('are built for a fixer but never served by the relay', async () => {
    const web = mkdtempSync(join(tmpdir(), 'talos-web-'))
    mkdirSync(join(web, 'assets'))
    writeFileSync(join(web, 'index.html'), '<html></html>')
    writeFileSync(join(web, 'assets', 'a.js'), 'console.log(1)')
    writeFileSync(join(web, 'assets', 'a.js.map'), '{"version":3}')
    relay = await startTestRelay({ webDir: web })
    expect((await fetch(`${relay.httpBase}/assets/a.js`)).status).toBe(200)
    expect((await fetch(`${relay.httpBase}/assets/a.js.map`)).status).toBe(404)
  })
})

describe('fatal errors', () => {
  it('is filed on the next boot, once, and the file is removed', async () => {
    relay = await startTestRelay()
    const dir = relay.dir
    await relay.stopKeepData()
    saveFatalProblem(dir, new Error('crashed last night'))
    expect(existsSync(join(dir, 'fatal-problem.json'))).toBe(true)
    relay = await startTestRelay({ dir })
    expect(existsSync(join(dir, 'fatal-problem.json'))).toBe(false)
    const b = await kit(relay)
      .bridge({ autoReply: false, verifyOwner: false, features: [PROBLEMS_FEATURE] })
      .connect()
    bridges.push(b)
    await b.waitNotified('problem.item')
    const got = b.notified.filter((f) => f.type === 'problem.item') as Array<{ problem: ProblemT }>
    expect(got).toHaveLength(1)
    expect(got[0]?.problem.message).toBe('crashed last night')
  })
})
