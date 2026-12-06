import { afterEach, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { SdkUsageEvent, type SdkUsageEventT } from '@talos-app/protocol'
import { TokenLedger } from '../../src/usage/token-ledger.ts'
import { createTurnUsageHook } from '../../src/usage/turn-usage.ts'
import { SESSION, tmpDir } from './fixtures.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const NOW = Date.parse('2026-08-01T10:01:00Z')
function rig() {
  const home = tmpDir()
  dirs.push(home)
  const ledger = new TokenLedger({ home, now: () => NOW })
  const events: SdkUsageEventT[] = []
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const hook = createTurnUsageHook({
    ledger,
    now: () => NOW,
    emit: (e) => void events.push(e),
    audit: (e, f) => void audits.push([e, f]),
  })
  return { ledger, events, audits, hook }
}
const result = (over: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  session_id: SESSION,
  uuid: 'res-1',
  duration_ms: 20_000,
  total_cost_usd: 0.0123,
  usage: { input_tokens: 100, cache_creation_input_tokens: 30, cache_read_input_tokens: 4000, output_tokens: 250 },
  ...over,
})

describe('the usage hook at a turn’s result', () => {
  it('emits one valid W0 usage event with the turn’s four channels and cost, and feeds the ledger the same turn', () => {
    const r = rig()
    r.hook('trip', result(), '2026-08-01T10:00:30Z')
    expect(r.events).toEqual([
      { thread: 'trip', turn: 1, tokens: { input: 100, output: 250, cacheRead: 4000, cacheNew: 30 }, costUsd: 0.0123 },
    ])
    expect(SdkUsageEvent.safeParse(r.events[0]).success).toBe(true)
    expect(r.ledger.totals().byRuntime.sdk).toMatchObject({
      turns: 1,
      input: 100,
      cacheNew: 30,
      cacheRead: 4000,
      output: 250,
    })
  })

  it('numbers a thread’s turns 1, 2, 3 and counts a result delivered twice once', () => {
    const r = rig()
    r.hook('trip', result({ uuid: 'a' }), null)
    r.hook('trip', result({ uuid: 'a' }), null)
    r.hook('trip', result({ uuid: 'b' }), null)
    expect(r.events.map((e) => e.turn)).toEqual([1, 1, 2])
    expect(r.ledger.totals().total.turns).toBe(2)
  })

  it('counts turns with empty result UUIDs within and across threads', () => {
    const r = rig()
    for (const thread of ['trip', 'trip', 'garden']) r.hook(thread, result({ uuid: '' }), null)
    expect(r.events.map((e) => e.turn)).toEqual([1, 2, 1])
    expect(r.ledger.totals().total.turns).toBe(3)
  })

  it('emits nothing and audits by code when the result carries no usage', () => {
    const r = rig()
    r.hook('trip', result({ usage: undefined }), null)
    expect(r.events).toEqual([])
    expect(r.audits).toEqual([['sdk_usage_unavailable', { thread: 'trip', subtype: 'success' }]])
    expect(r.ledger.totals().total.turns).toBe(0)
  })

  it('never throws into the runner: a failing sink is audited', () => {
    const r = rig()
    const hook = createTurnUsageHook({
      ledger: r.ledger,
      now: () => NOW,
      emit: () => {
        throw new Error('sink down')
      },
      audit: (e, f) => void r.audits.push([e, f]),
    })
    expect(() => hook('trip', result(), null)).not.toThrow()
    expect(r.audits).toEqual([['sdk_usage_hook_failed', { thread: 'trip', error: 'sink down' }]])
  })

  it('leaves out an event the contract refuses (a thread id that is not one) and says so', () => {
    const r = rig()
    r.hook('Not A Thread!', result(), null)
    expect(r.events).toEqual([])
    expect(r.audits.map(([e]) => e)).toContain('sdk_usage_event_invalid')
  })
})
