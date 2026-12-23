// HB5b: test_required, a warning since audit #10. A change that leaves a heartbeat ENABLED with no passing test of those exact
// settings, under 24 hours old, goes ahead: its card (and the result once it is applied) tells the owner it has not been tested yet
// and how to test it. That holds whichever door the change comes by: the agent's schedule_propose, the owner's schedule.patch frame,
// an adopt. The check sits in prepareCard (and is asked again when the card is approved). Only a change that cannot be judged (the
// current job or the new settings cannot be read) is refused. The bridge, relay frames and app frames are the real ones; Chronos
// is a replay of its recorded output. Passes are written with `recordPass`, the one function the bridge itself writes them with.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CardT, HEARTBEAT_META_KEY, heartbeatConfigHashOf } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { recordPass, testsFile, UNTESTED_WARNING } from '../../src/heartbeat/tested.ts'
import { longTimeouts, type SchedHarness, startSched, waitFor } from './harness.ts'
import { fixture, ReplayBox } from './replay-box.ts'

longTimeouts()
setDefaultTimeout(t(120_000))

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const gh = { id: 'gh-main', kind: 'github', enabled: true, args: { repos: ['acme/widgets'] }, timeout_s: 30 }
const good = {
  schema: 'talos.heartbeat/1',
  mode: 'shadow',
  sources: [gh],
  mutes: [],
  wake_cap_per_day: 3,
  run_timeout_s: 120,
}
const SLOTS = ['09:45', '12:15', '14:45', '17:15']
const META = (c: unknown = good) => ({ [HEARTBEAT_META_KEY]: c })
const V2 = { relayFeatures: ['schedules/1', 'schedules/2', 'heartbeat/1'] }
/** The job's result thread lives in the Talos sidecar, not in Chronos: `check-in` has its own thread, as a heartbeat must. */
const start = (box: ReplayBox) => {
  const home = mkdtempSync(join(tmpdir(), 'hb-req-'))
  writeFileSync(join(home, 'schedules-meta.json'), JSON.stringify({ jobs: { 'check-in': { thread_id: 'inbox' } } }))
  return startSched({ box, relay: V2, now: box.now, home })
}
const validOk = (box: ReplayBox) => {
  const v = fixture<Record<string, unknown>>('chronos-0.4', 'validate-times-create')
  box.answer('validate', { ok: true, normalized: v.normalized, preview: v.preview, expected_etag: v.expected_etag })
}
const pass = (cfg: unknown = good, ageMs = 0) => recordPass(h.home, heartbeatConfigHashOf(cfg), h.clock.now() - ageMs)

const propose = (over: Record<string, unknown> = {}, cfg: unknown = good) => ({
  op: 'create',
  thread_id: 'general',
  reason: 'a heartbeat',
  name: 'New Beat',
  when: { type: 'times', days: 'weekdays', times: SLOTS },
  meta: META(cfg),
  prompt: 'Check.\n',
  runner: 'session',
  permissions: 'full',
  allowed_tools: [],
  result_thread_id: 'inbox',
  ...over,
})

type Outcome = { refused: string } | { warning: string | undefined }
const cardsSent = () =>
  h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.create').map((r) => r.frame)
/** Accepted with no untested warning on its card. */
const quiet = (o: Outcome) => 'warning' in o && !String(o.warning ?? '').includes(UNTESTED_WARNING)
/** Accepted, and its card says the settings were not tested and how to test them. */
const warned = (o: Outcome) => 'warning' in o && String(o.warning ?? '').includes(UNTESTED_WARNING)
const viaTool = async (args: Record<string, unknown>): Promise<Outcome> => {
  const before = cardsSent().length
  const r = await h.bridge.callTool('schedule_propose', args)
  if (r.isError) return { refused: r.content[0]?.text ?? '' }
  await waitFor(() => cardsSent().length > before, 8000, 'the card')
  const f = cardsSent().at(-1) as { card?: CardT }
  return { warning: f.card?.warning }
}

// Split from heartbeat-test-required.test.ts (2026-11-29) so neither file runs into the 300 s per-file cap; same helpers, tests unchanged.

describe('test_required: the ledger fails closed (no pass), and is asked again at approval', () => {
  test('a ledger that is missing, corrupt, of another schema or full of junk is "no pass": the warning', async () => {
    const box = ReplayBox.times()
    validOk(box)
    h = await start(box)
    const file = testsFile(h.home)
    pass(good)
    expect(quiet(await viaTool(propose()))).toBe(true)
    for (const junk of [
      '',
      '{',
      '[]',
      'null',
      '{"schema":"other","passes":{}}',
      JSON.stringify({ schema: 'talos.heartbeat-tests/1', passes: { [heartbeatConfigHashOf(good)]: 'not a time' } }),
    ]) {
      writeFileSync(file, junk)
      expect(warned(await viaTool(propose())), junk).toBe(true)
    }
    rmSync(file)
    expect(warned(await viaTool(propose()))).toBe(true)
  })

  test('the whole chain through the real door: the app tests, the bridge remembers, and then Turn on has no warning', async () => {
    const box = ReplayBox.times()
    validOk(box)
    const dir = mkdtempSync(join(tmpdir(), 'hb-chain-'))
    const src = join(dir, 's.sh')
    writeFileSync(
      src,
      `#!/bin/sh\ncat >/dev/null\nprintf '%s' '{"schema":"talos.heartbeat-source/1","status":"ok","cursor":null,"items":[]}'\n`,
      { mode: 0o755 },
    )
    h = await start(box)
    const cfg = {
      ...good,
      sources: [{ id: 'news', kind: 'command', enabled: true, args: { argv: ['/bin/sh', src] }, timeout_s: 5 }],
    }
    expect(warned(await viaTool(propose({}, cfg)))).toBe(true)
    const req = await h.app.testHeartbeat(cfg)
    await h.app.expectFrame(
      'heartbeat.test_result',
      (x) => x.request_id === (req as unknown as { request_id: string }).request_id,
      { answerTo: req, direction: 'in', timeoutMs: 20_000 },
    )
    expect(existsSync(testsFile(h.home))).toBe(true)
    expect(quiet(await viaTool(propose({}, cfg)))).toBe(true)
    // and a test of other settings does not count for this one
    expect(warned(await viaTool(propose({}, { ...cfg, wake_cap_per_day: 1 })))).toBe(true)
    await waitFor(() => readFileSync(testsFile(h.home), 'utf8').length > 0, 1000, 'ledger')
  })
})
