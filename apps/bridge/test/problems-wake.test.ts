import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { newUlid, type ProblemT, problemFingerprint } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { ProblemService } from '../src/problems/service.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

function report(over: Partial<ProblemT> = {}): ProblemT {
  return {
    id: newUlid(),
    source: 'web',
    kind: 'owner',
    fingerprint: 'a'.repeat(32),
    at: '2026-11-24T10:00:00.000Z',
    name: 'Report',
    message: 'the thread says working',
    steps: 'It shows that you are working, but my terminal is parked.',
    frames: [],
    versions: { app: '1.2.3', protocol: '1' },
    device: 'browser',
    routes: ['thread'],
    truncated: false,
    ...over,
  }
}
const item = (p: ProblemT, frameId = p.id) => ({ type: 'problem.item', id: frameId, problem: p })
const idOf = (p: ProblemT) => problemFingerprint(p).slice(0, 12)
const consumed = (hh: Harness, id: string) =>
  hh.relay.rec.of('ack', 'from_bridge').some((a) => a.ref === id && (a as { stage?: string }).stage === 'consumed')
const wakes = (hh: Harness) => hh.notes.filter((n) => n.meta.kind === 'bug_report')

describe('an owner bug report on a live bridge', () => {
  test('the same report sent again, under a new frame id, wakes nobody a second time', async () => {
    h = await startHarness()
    const p = report()
    h.relay.sendToBridge(item(p), { durable: true })
    await waitFor(() => wakes(h as Harness).length === 1, 5000, 'the wake')
    const again = newUlid()
    h.relay.sendToBridge(item(p, again), { durable: true })
    await waitFor(() => consumed(h as Harness, again), 5000, 'the resend consumed')
    await h.bridge.ctx.mainWake?.tick()
    expect(wakes(h)).toHaveLength(1)
  })

  test('a wake Main could not take is not lost: it is sent on a later poll', async () => {
    h = await startHarness()
    const wake = h.bridge.ctx.mainWake
    expect(wake).toBeDefined()
    const p = report()
    // the channel refuses once: the notification is kept, and the filed report still answers consumed
    const emit = h.bridge.ctx.emit
    let refuse = true
    h.bridge.ctx.emit = async (n) => {
      if (refuse && n.meta.kind === 'bug_report') throw new Error('channel down')
      return emit(n)
    }
    h.relay.sendToBridge(item(p), { durable: true })
    await waitFor(() => consumed(h as Harness, p.id), 5000, 'consumed')
    expect(wakes(h)).toHaveLength(0)
    refuse = false
    await wake?.tick()
    expect(wakes(h)).toHaveLength(1)
    await wake?.tick()
    expect(wakes(h)).toHaveLength(1)
  })
})

describe('which reports wake Main (the service on its own)', () => {
  function service(home: string, calls: Array<{ fingerprint: string; summary: string }>) {
    return new ProblemService({
      home,
      clock: fakeClock(),
      log: nullLogger,
      timezone: () => 'Etc/GMT+5',
      bridgeVersion: '0.0.0-test',
      notice: async () => {},
      wake: async (a) => void calls.push(a),
    })
  }

  test('only an owner report, from the owner own app, wakes', async () => {
    const home = tempHome()
    const calls: Array<{ fingerprint: string; summary: string }> = []
    const svc = service(home, calls)
    await svc.onItem(report({ kind: 'auto', steps: undefined, message: 'auto one' }))
    await svc.onItem(
      report({ source: 'install', install: 'friend', message: 'from another install', steps: 'stranger words' }),
    )
    expect(calls).toHaveLength(0)
    const mine = report()
    await svc.onItem(mine)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.fingerprint.slice(0, 12)).toBe(idOf(mine))
    expect(calls[0]?.summary).toContain('It shows that you are working')
  })
})
