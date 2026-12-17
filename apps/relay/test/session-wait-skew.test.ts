import type { AgentConfigT, PushIntent, WorkersStatusT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { expect, it } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../src/core/default-config.ts'
import { SessionWait } from '../src/core/session-wait.ts'
import type { Store } from '../src/core/store.ts'

const MIN = 60_000
const T0 = Date.parse('2026-11-13T17:00:00.000Z')

async function pushesFor(skewMs: number, waitedMs: number): Promise<PushIntent[]> {
  const clock = fakeClock(new Date(T0).toISOString())
  const state = new Map<string, string>([['mac_clock_skew_ms', String(skewMs)]])
  const store = {
    openCards: () => [],
    getState: (k: string) => state.get(k) ?? null,
    setState: (k: string, v: string) => void state.set(k, v),
    deleteState: (k: string) => void state.delete(k),
    stateKeys: (p: string) => [...state.keys()].filter((k) => k.startsWith(p)),
  } as unknown as Store
  const sent: PushIntent[] = []
  const push = {
    async notifyCounted(intent: PushIntent) {
      sent.push(intent)
      return { sent: 1, ok: 1, native: { sent: 0, ok: 0 } }
    },
  }
  const cfg = DEFAULT_AGENT_CONFIG as unknown as AgentConfigT
  const w = new SessionWait({ store, clock, log: { error() {}, info() {} } as never, push, config: () => cfg })
  w.start()
  const macNow = new Date(T0 - skewMs).toISOString()
  const since = new Date(T0 - skewMs - waitedMs).toISOString()
  const st = {
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'general', state: 'live', needs_you: { kind: 'trust this folder', since } }],
    governor: { state: 'ok' },
    at: macNow,
  } as unknown as WorkersStatusT
  w.update(st)
  await w.tick()
  w.stop()
  return sent
}

it('a Mac 15 minutes slow: a wait that has just begun is not pushed as 10 minutes old (#1614)', async () => {
  expect(await pushesFor(15 * MIN, 0)).toEqual([])
})

it('a Mac 15 minutes fast: a wait that is 10 minutes old is pushed on time (#1614)', async () => {
  expect(await pushesFor(-15 * MIN, 11 * MIN)).toHaveLength(1)
})
