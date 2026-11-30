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
import { type CardT, HEARTBEAT_META_KEY, HEARTBEAT_TEST_VALID_MS, heartbeatConfigHashOf } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import {
  HOW_TO_TEST,
  recordPass,
  testRequiredProblem,
  testsFile,
  UNTESTED_WARNING,
} from '../../src/heartbeat/tested.ts'
import { longTimeouts, type Req, type SchedHarness, startSched, waitFor } from './harness.ts'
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
/** A job on disk with a heartbeat in its meta. */
const onDisk = (box: ReplayBox, over: Record<string, unknown> = {}, cfg: unknown = good) => {
  const detail = fixture<{ schedule: Record<string, unknown> & { content_hash: string; etag: string } }>(
    'chronos-0.4',
    'detail-times-meta',
  )
  Object.assign(detail.schedule, { meta: META(cfg), runner: 'session', permissions: 'full', enabled: true }, over)
  box.answer('detail', detail)
  return detail.schedule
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
const draft = (over: Record<string, unknown> = {}, cfg: unknown = good) => ({
  id: 'new-beat',
  name: 'New Beat',
  description: '',
  when: { type: 'times', days: 'weekdays', times: SLOTS },
  catchup_min: 60,
  enabled: true,
  runner: 'session',
  permissions: 'full',
  allowed_tools: [],
  model: null,
  notify: 'failure',
  thread_id: 'inbox',
  prompt: 'Check.\n',
  meta: META(cfg),
  ...over,
})

type Door = {
  name: string
  /** A change that leaves the heartbeat enabled with `cfg`; `box` has the job on disk when the door needs one. */
  setup(box: ReplayBox): void
  /** The card the change made (with its warning, if any), or the refusal words. */
  go(cfg: unknown): Promise<Outcome>
}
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
const viaFrame = async (change: Record<string, unknown>) => {
  const f = await h.app.patchSchedule(change, 'general')
  const got: Outcome = await Promise.race([
    h.app
      .expectFrame('error', (r) => r.ref === (f as unknown as Req).id, { direction: 'in', timeoutMs: 8000 })
      .then((e) => ({ refused: `${e.message} ${JSON.stringify(e.fields)}` })),
    h.app
      .expectFrame('card.create', (c) => (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id, {
        direction: 'in',
        timeoutMs: 8000,
      })
      .then((c) => ({ warning: (c.card as CardT).warning })),
  ])
  return got
}
const doors: Door[] = [
  {
    name: 'the agent (schedule_propose create)',
    setup: (box) => validOk(box),
    go: (cfg) => viaTool(propose({}, cfg)),
  },
  {
    name: 'the owner (schedule.patch create)',
    setup: (box) => validOk(box),
    go: (cfg) => viaFrame({ op: 'create', draft: draft({}, cfg) }),
  },
  {
    name: 'the owner (schedule.patch update, Turn on)',
    setup: (box) => {
      validOk(box)
      onDisk(box, { enabled: false })
    },
    go: (cfg) =>
      viaFrame({ op: 'update', id: 'check-in', base_etag: ONDISK_ETAG, set: { enabled: true, meta: META(cfg) } }),
  },
  {
    name: 'the agent (schedule_propose update, Turn on)',
    setup: (box) => {
      validOk(box)
      onDisk(box, { enabled: false })
    },
    go: (cfg) =>
      viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', enabled: true, meta: META(cfg) }),
  },
  {
    name: 'an adopt',
    setup: (box) => {
      validOk(box)
    },
    go: () => viaFrame({ op: 'adopt', id: 'check-in', content_hash: ONDISK_HASH }),
  },
]
const ONDISK_ETAG = fixture<{ schedule: { etag: string } }>('chronos-0.4', 'detail-times-meta').schedule.etag
const ONDISK_HASH = fixture<{ schedule: { content_hash: string } }>('chronos-0.4', 'detail-times-meta').schedule
  .content_hash

/** Starts a harness for a door. The adopt door adopts whatever is on disk, so that is `cfg` itself. */
async function begin(door: Door, cfg: unknown) {
  const box = ReplayBox.times()
  door.setup(box)
  if (door.name === 'an adopt') onDisk(box, { enabled: true }, cfg)
  else if (door.name.includes('update')) onDisk(box, { enabled: false }, good)
  h = await start(box)
  return box
}

describe('test_required: every door lets an untested enabled heartbeat through, with a warning on its card', () => {
  test('the warning says it has not been tested and how to test it, in plain words', () => {
    expect(UNTESTED_WARNING).toBe(`Not tested yet with these settings. ${HOW_TO_TEST}`)
    expect(HOW_TO_TEST).toBe('To test it: Schedules, Heartbeat, Test.')
    expect(UNTESTED_WARNING.length).toBeLessThanOrEqual(160) // a card's warning
  })
  for (const door of doors) {
    test(`${door.name}: no passing test: a card is made, Chronos is asked, and the card carries the warning`, async () => {
      const box = await begin(door, good)
      const out = await door.go(good)
      expect(warned(out), JSON.stringify(out)).toBe(true)
      expect(box.callsOf('validate').length + (door.name === 'an adopt' ? 1 : 0)).toBeGreaterThan(0)
    })
    test(`${door.name}: a fresh pass for the same settings: a card with no warning`, async () => {
      const box = await begin(door, good)
      pass(good)
      const out = await door.go(good)
      expect(quiet(out), JSON.stringify(out)).toBe(true)
      expect(box.callsOf('validate').length + (door.name === 'an adopt' ? 1 : 0)).toBeGreaterThan(0)
    })
    test(`${door.name}: a pass for DIFFERENT settings is no pass: the warning`, async () => {
      await begin(door, good)
      pass({ ...good, mode: 'live' })
      pass({ ...good, wake_cap_per_day: 2 })
      expect(warned(await door.go(good))).toBe(true)
    })
    test(`${door.name}: a pass older than 24 hours is no pass, one at exactly 24 hours still is, one from the future is not`, async () => {
      await begin(door, good)
      pass(good, HEARTBEAT_TEST_VALID_MS + 1)
      expect(warned(await door.go(good))).toBe(true)
      pass(good, -10 * 60_000) // the clock was set back: a pass stamped ahead of now
      expect(warned(await door.go(good))).toBe(true)
      pass(good, HEARTBEAT_TEST_VALID_MS)
      expect(quiet(await door.go(good)), 'exactly 24 h old').toBe(true)
    })
  }
})

describe('test_required: what needs no test', () => {
  test('a heartbeat saved OFF needs none (how setup works): agent create and owner create', async () => {
    const box = ReplayBox.times()
    validOk(box)
    h = await start(box)
    expect(quiet(await viaTool(propose({ enabled: false })))).toBe(true)
    expect(quiet(await viaFrame({ op: 'create', draft: draft({ enabled: false, id: 'off-beat' }) }))).toBe(true)
  })

  test('turning an enabled heartbeat OFF never needs one, however old the last pass is (or if there never was one)', async () => {
    const box = ReplayBox.times()
    validOk(box)
    onDisk(box)
    h = await start(box)
    expect(
      quiet(await viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', enabled: false })),
    ).toBe(true)
    expect(
      quiet(await viaFrame({ op: 'update', id: 'check-in', base_etag: ONDISK_ETAG, set: { enabled: false } })),
    ).toBe(true)
  })

  test('an update that leaves an already-ON heartbeat with the same settings (a rename, a thread move) or changes only its mutes needs none', async () => {
    const box = ReplayBox.times()
    validOk(box)
    onDisk(box)
    h = await start(box)
    expect(
      quiet(await viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', name: 'Renamed' })),
    ).toBe(true)
    const muted = { ...good, mutes: [{ source: 'gh-main', key: 'pr:1', until: '2099-01-01T00:00:00.000Z' }] }
    expect(
      quiet(await viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', meta: META(muted) })),
    ).toBe(true)
  })

  test('but any other change to the settings of an ON heartbeat (wake cap, mode, a source) warns until a fresh pass', async () => {
    const box = ReplayBox.times()
    validOk(box)
    onDisk(box)
    h = await start(box)
    for (const next of [
      { ...good, wake_cap_per_day: 2 },
      { ...good, mode: 'live' },
      { ...good, sources: [{ ...gh, timeout_s: 20 }] },
    ]) {
      const out = await viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', meta: META(next) })
      expect(warned(out), JSON.stringify(next)).toBe(true)
      pass(next)
      expect(
        quiet(await viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', meta: META(next) })),
      ).toBe(true)
    }
  })

  test('a job that is not a heartbeat is untouched by the rule', async () => {
    const box = ReplayBox.times()
    validOk(box)
    h = await start(box)
    expect(quiet(await viaTool(propose({ meta: { other: 1 } }, undefined)))).toBe(true)
  })
})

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

  test('the pass behind a card is looked at again when the card is approved: gone by then = saved, and the result says it is untested', async () => {
    const box = ReplayBox.times()
    // what Chronos hands back is what the card will apply, so it carries the heartbeat the owner asked for
    const v = fixture<{ normalized: { draft: Record<string, unknown> } } & Record<string, unknown>>(
      'chronos-0.4',
      'validate-times-create',
    )
    Object.assign(v.normalized.draft, { meta: META(good), runner: 'session', enabled: true })
    box.answer('validate', { ok: true, normalized: v.normalized, preview: v.preview, expected_etag: v.expected_etag })
    box.answer('apply', { ok: true, id: v.normalized.draft.id, etag: v.expected_etag }) // written as drawn
    h = await start(box)
    pass(good)
    const f = await h.app.patchSchedule({ op: 'create', draft: draft() }, 'general')
    const cc = await h.app.expectFrame(
      'card.create',
      (c) => (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
      { direction: 'in' },
    )
    const card = cc.card as CardT
    rmSync(testsFile(h.home)) // a day passes / the file is lost: no pass stands behind the card any more
    const token = h.relay.mintStepup(`card:${card.id}`)
    await h.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: token })
    expect(card.warning ?? '').not.toContain(UNTESTED_WARNING) // it was tested when drawn
    const upd = await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
      direction: 'in',
      timeoutMs: 15_000,
    })
    expect(JSON.stringify(upd.result)).toContain(UNTESTED_WARNING)
    expect(box.callsOf('apply').length).toBeGreaterThan(0)
  })

  test('control: with the pass still standing, the same approved card reaches Chronos and its result has no warning', async () => {
    const box = ReplayBox.times()
    const v = fixture<{ normalized: { draft: Record<string, unknown> } } & Record<string, unknown>>(
      'chronos-0.4',
      'validate-times-create',
    )
    Object.assign(v.normalized.draft, { meta: META(good), runner: 'session', enabled: true })
    box.answer('validate', { ok: true, normalized: v.normalized, preview: v.preview, expected_etag: v.expected_etag })
    box.answer('apply', { ok: true, id: v.normalized.draft.id, etag: v.expected_etag }) // written as drawn
    h = await start(box)
    pass(good)
    const f = await h.app.patchSchedule({ op: 'create', draft: draft() }, 'general')
    const cc = await h.app.expectFrame(
      'card.create',
      (c) => (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
      { direction: 'in' },
    )
    const card = cc.card as CardT
    await h.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: h.relay.mintStepup(`card:${card.id}`) })
    await waitFor(() => box.callsOf('apply').length > 0, 15_000, 'the apply to reach Chronos')
    const upd = await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
      direction: 'in',
      timeoutMs: 15_000,
    })
    expect(JSON.stringify(upd.result)).not.toContain(UNTESTED_WARNING)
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
      { direction: 'in', timeoutMs: 20_000 },
    )
    expect(existsSync(testsFile(h.home))).toBe(true)
    expect(quiet(await viaTool(propose({}, cfg)))).toBe(true)
    // and a test of other settings does not count for this one
    expect(warned(await viaTool(propose({}, { ...cfg, wake_cap_per_day: 1 })))).toBe(true)
    await waitFor(() => readFileSync(testsFile(h.home), 'utf8').length > 0, 1000, 'ledger')
  })
})

describe('HB5b review R1-1: an unreadable schedule never lets a change through', () => {
  const READ_FAIL = "Couldn't read the current schedule; try again"
  test('a Turn-on card approved while Chronos cannot be read is refused, and nothing is written', async () => {
    const box = ReplayBox.times()
    // what Chronos hands back is what the card applies: an update that turns the job on
    const v = fixture<Record<string, unknown>>('chronos-0.4', 'validate-times-create')
    box.answer('validate', {
      ok: true,
      normalized: { op: 'update', id: 'check-in', base_etag: ONDISK_ETAG, set: { enabled: true } },
      preview: v.preview,
      expected_etag: v.expected_etag,
    })
    onDisk(box, { enabled: false })
    let broken = false
    const home = mkdtempSync(join(tmpdir(), 'hb-req-'))
    writeFileSync(join(home, 'schedules-meta.json'), JSON.stringify({ jobs: { 'check-in': { thread_id: 'inbox' } } }))
    h = await startSched({
      box,
      relay: V2,
      now: box.now,
      home,
      wrapAdapter: (a) =>
        new Proxy(a, {
          get(t, p) {
            if (p === 'detail')
              return async (...args: unknown[]) => {
                if (broken) throw new Error('chronos did not answer')
                return (t as never as { detail: (...a: unknown[]) => unknown }).detail(...args)
              }
            const v = (t as unknown as Record<string | symbol, unknown>)[p]
            return typeof v === 'function' ? v.bind(t) : v
          },
        }),
    })
    pass(good)
    const f = await h.app.patchSchedule(
      { op: 'update', id: 'check-in', base_etag: ONDISK_ETAG, set: { enabled: true } },
      'general',
    )
    const cc = await h.app.expectFrame(
      'card.create',
      (c) => (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
      { direction: 'in' },
    )
    const card = cc.card as CardT
    broken = true
    await h.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: h.relay.mintStepup(`card:${card.id}`) })
    const upd = await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
      direction: 'in',
      timeoutMs: 15_000,
    })
    expect(JSON.stringify(upd.result)).toContain(READ_FAIL)
    expect(box.callsOf('apply')).toEqual([])
  })

  test('with no base to look at, an update without meta and an adopt are refused; a pure switch-off is not; a create does not need one', () => {
    const home = mkdtempSync(join(tmpdir(), 'hb-req-'))
    const update = { op: 'update', id: 'x', base_etag: 'e', set: { name: 'Renamed' } } as never
    const adopt = { op: 'adopt', id: 'x', content_hash: 'h' } as never
    expect(testRequiredProblem(home, Date.now(), update, null)).toContain(READ_FAIL)
    expect(testRequiredProblem(home, Date.now(), adopt, null)).toContain(READ_FAIL)
    expect(
      testRequiredProblem(
        home,
        Date.now(),
        { op: 'update', id: 'x', base_etag: 'e', set: { enabled: false } } as never,
        null,
      ),
    ).toBeNull()
    expect(testRequiredProblem(home, Date.now(), { op: 'delete', id: 'x', base_etag: 'e' } as never, null)).toBeNull()
  })
})

describe('HB5b review R1-5: settings on disk that no longer parse strictly', () => {
  test('without a fresh pass for the NEW settings an update warns (and is not refused as "could not be read"); with one, no warning', async () => {
    const box = ReplayBox.times()
    validOk(box)
    onDisk(box, { enabled: true }, { ...good, future_key: 1 }) // the strict parse of what is on disk fails
    h = await start(box)
    const next = { ...good, wake_cap_per_day: 2 }
    const out = await viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', meta: META(next) })
    expect(warned(out), JSON.stringify(out)).toBe(true)
    pass(next)
    expect(
      quiet(await viaTool({ op: 'update', id: 'check-in', thread_id: 'general', reason: 'x', meta: META(next) })),
    ).toBe(true)
  })
})
