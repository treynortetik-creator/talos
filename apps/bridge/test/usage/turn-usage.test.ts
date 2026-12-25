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
  it('emits one valid W0 usage event with the turn’s four channels and cost, and feeds the ledger the same turn', async () => {
    const r = rig()
    await r.hook('trip', result(), '2026-08-01T10:00:30Z')
    expect(r.events).toEqual([
      { thread: 'trip', turn: 1, tokens: { input: 100, output: 250, cacheRead: 4000, cacheNew: 30 }, costUsd: 0.0123 },
    ])
    expect(SdkUsageEvent.safeParse(r.events[0]).success).toBe(true)
    expect((await r.ledger.totals()).byRuntime.sdk).toMatchObject({
      turns: 1,
      input: 100,
      cacheNew: 30,
      cacheRead: 4000,
      output: 250,
    })
  })
})
