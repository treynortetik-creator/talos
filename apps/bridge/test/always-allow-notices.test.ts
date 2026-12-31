// An always-allowed pass is recorded in the thread but never buzzes the phone (owner 2026-11-15: "I got a lot of allowed deploy stuff"), and passes in one thread within ten minutes fold into one line
// with a count. The message store cannot edit a line, so the first pass posts its own line at once and the later ones in the window come as ONE summary line when the window ends.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { allowWithoutCard, PASS_RECORD_PREFIX } from '../src/always-allow.ts'
import { advanceSteps, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const MIN = 60_000
const start = async (grants: string[]) => {
  const clock = fakeClock('2026-11-15T15:00:00.000Z')
  h = await startHarness({
    clock,
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    config: (c) => ({ ...c, always_allow: grants.map((kind) => ({ kind, destination: null })) }) as typeof c,
  })
  return { x: h, clock }
}
const lines = (x: Harness, thread = 'general') =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'reply')
    .map((r) => r.raw as { message: { text: string; thread_id: string }; silent?: true; sent_always_allowed?: true })
    .filter((m) => m.message.thread_id === thread)

test('an always-allowed pass is a yes once its line is saved, not when a slow relay has taken it', async () => {
  const { ctx } = (await start(['push'])).x.bridge
  ;(ctx.transport as unknown as { client: { send(): boolean } }).client.send = () => true // no ack ever comes, and the clock stands
  expect(await allowWithoutCard(ctx, { kind: 'push', title: 'git push', thread_id: 'general' })).toStartWith('approved')
  expect(ctx.store.outboxList().some((r) => r.json.includes('git push'))).toBe(true)
})

describe('a credential in a passed command is never kept', () => {
  test('curl -u user:pass and ?api_key= are gone from the stored record, the log, the first line and the folded line', async () => {
    const { x, clock } = await start(['push'])
    const logged: string[] = []
    const warn = x.bridge.ctx.log.warn.bind(x.bridge.ctx.log)
    x.bridge.ctx.log.warn = ((m: string, f?: Record<string, unknown>) => {
      logged.push(JSON.stringify([m, f]))
      return warn(m, f)
    }) as typeof warn
    const cmd = 'curl -u alex:hunter2 "https://api.example.com/x?api_key=abc123zz&n=1"'
    await allowWithoutCard(x.bridge.ctx, { kind: 'push', title: cmd, thread_id: 'general' })
    await allowWithoutCard(x.bridge.ctx, { kind: 'push', title: cmd, thread_id: 'general' })
    await waitFor(() => x.bridge.ctx.store.outboxCount() === 0, 4000, 'the first line taken')
    await advanceSteps(clock, 10 * MIN + 1000, 20_000, x.bridge.client)
    await waitFor(() => lines(x).length === 2, 4000, 'both lines')
    const everything = [
      ...x.bridge.ctx.store.kvKeys(PASS_RECORD_PREFIX).map((k) => x.bridge.ctx.store.kvGet(k) as string),
      ...logged,
      ...lines(x).map((l) => l.message.text),
    ].join('\n')
    expect(everything).not.toContain('hunter2')
    expect(everything).not.toContain('abc123zz')
    expect(everything).toContain('alex:[redacted]')
    expect(everything).toContain('api_key=[redacted]&n=1')
    expect(logged.some((l) => l.includes('always-allow pass'))).toBe(true)
  })
})
