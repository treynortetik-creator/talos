// HB5b through the REAL bridge (live, in process, on an injected clock) and the REAL Chronos CLI: the app's signed
// `heartbeat.test` is acked at once, the sources really run in dry mode, and `heartbeat.test_result` comes back in the shape the
// app reads. A pass is remembered by the bridge (and only a real pass).
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { heartbeatTestPassed, newUlid, parseHeartbeatTestResult } from '@talos-app/protocol'
import { mkFrame, readPid, waitForDead } from '@talos-app/testkit'
import { testsFile } from '../../src/heartbeat/tested.ts'
import { longTimeouts, type SchedHarness, startSched } from '../schedules/harness.ts'
import { cmd, config, item, ok, printing, script, tmpDir } from './kit.ts'

longTimeouts()

const T0950 = '2026-10-05T13:50:00Z'
// biome-ignore lint/suspicious/noExplicitAny: a test's view of JSON
type J = any
let h = undefined as unknown as SchedHarness
let dir: string
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})
const begin = async () => {
  dir = tmpDir('hb-tr-')
  h = await startSched({ now: T0950, heartbeat: { secondMs: 100 } })
}

async function ask(cfg: Record<string, unknown>) {
  const f = await h.app.testHeartbeat(cfg)
  const res = await h.app.expectFrame('heartbeat.test_result', (x) => x.request_id === (f as J).request_id, {
    answerTo: f,
    direction: 'in',
    timeoutMs: 20_000,
  })
  return { res: res.result as J }
}
describe('heartbeat.test answered by the bridge', () => {
  test('a live preview distinguishes a wake from a silent update', async () => {
    await begin()
    const cfg = config([cmd('news', printing(dir, 'n', ok([item('a1', { level: 'act' }), item('f1')])))], {
      mode: 'live',
    })
    const { res } = await ask(cfg)
    const parsed = parseHeartbeatTestResult(res)
    expect(parsed.ok && heartbeatTestPassed(parsed.result, cfg, h.clock.now())).toBe(true)
    expect(res.would_wake).toMatchObject([{ title: 'Item a1' }])
    expect(res.would_post).toMatchObject([{ title: 'Item f1' }])
  })

  test('a hanging source is killed at run_timeout_s with its children, the answer says why, and it is not a pass', async () => {
    dir = tmpDir('hb-tr-')
    h = await startSched({ now: T0950, heartbeat: { secondMs: 60 } })
    const pidFile = join(dir, 'child.pid')
    const hang = script(dir, 'hang', `sleep 60 &\necho $! > '${pidFile}'\nwait`)
    const { res } = await ask(config([cmd('slow', hang, { timeout_s: 60 })], { run_timeout_s: 30 }))
    expect(res.sources[0]).toMatchObject({ id: 'slow', ok: false })
    expect(res.sources[0].error).toContain('time limit')
    const pid = readPid(pidFile)
    expect(await waitForDead(pid)).toBe(true) // killed: gone, or a zombie that init has not reaped yet
    expect(existsSync(testsFile(h.home))).toBe(false)
  })
})

describe('what the bridge refuses', () => {
  test('an unsigned frame, and a signed frame whose settings were changed after signing, are refused and no source runs', async () => {
    await begin()
    const src = printing(dir, 'n', ok([]))
    const cfg = config([cmd('news', src)])
    // unsigned
    const bare = mkFrame('heartbeat.test', { request_id: newUlid(), config: cfg, window_h: 24, with_agent: false })
    h.app.send(bare)
    const e1 = await h.app.expectFrame('error', (x) => x.ref === bare.id, { direction: 'in' })
    expect(['sig_invalid', 'device_not_pinned', 'bad_frame']).toContain(e1.code as string)
    // signed for one config, sent with another (what was shown is what was signed)
    const signed = (await h.app.testHeartbeat(cfg as never)) as J
    await h.app.expectFrame('heartbeat.test_result', (x) => x.request_id === signed.request_id, {
      answerTo: signed,
      direction: 'in',
      timeoutMs: 20_000,
    })
    rmSync(join(dir, 'n.stdin'))
    const evil = {
      ...signed,
      id: newUlid(),
      request_id: newUlid(),
      config: { ...cfg, mode: 'shadow' === cfg.mode ? 'live' : 'shadow' },
    }
    h.app.send(evil)
    const e2 = await h.app.expectFrame('error', (x) => x.ref === evil.id, { direction: 'in' })
    expect(e2.code).toBe('sig_invalid')
    expect(existsSync(join(dir, 'n.stdin'))).toBe(false)
  })
})
