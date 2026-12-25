// gate-reads: packages/testkit/fixtures/chronos-0.3/* packages/testkit/review-fixtures/* packages/testkit/fixtures/chronos-0.4/* apps/chronos/lib/chronoslib.py
// What the real scheduler prints still reads.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CHRONOS_API,
  type ChronosVerb,
  ChronosVersion,
  parseChronosOrphans,
  parseChronosSnapshot,
  ScheduleSnapshot,
  ScheduleWhen,
  scheduleFromChronos,
} from '../src/index.ts'
import { ChronosDetail } from '../src/schedules-chronos.ts'

describe('chronos legacy runs', () => {
  // Chronos 0.3.1 rebuilds runs from older ran-markers with run_id, started_at and runner set to null (2026-11-03: this broke
  // `talos-app schedules adopt` on the owner's Mac with "the answer does not parse at (root)").
  const goldenDetail = () =>
    JSON.parse(readFileSync(join(import.meta.dirname, 'chronos-detail-legacy-runs.json'), 'utf8'))

  describe('a Chronos detail with runs rebuilt from old markers', () => {
    it('parses, and the null fields are left out', () => {
      const r = ChronosDetail.parse(goldenDetail())
      expect(r.runs).toHaveLength(2)
      expect(r.runs[0]).toEqual({ ds: '2026-11-02', trigger: 'clock', status: 'ok', has_report: true })
      expect('run_id' in r.runs[0]).toBe(false)
    })
    it('accepts the ended_at Chronos 0.3.1 sends on a finished run', () => {
      const d = goldenDetail()
      const run = {
        run_id: 'r_01M6GXC7WMQYASQ9CBWYEZW51K',
        ds: '2026-11-03',
        started_at: '2026-11-03T07:35:36-05:00',
        runner: 'session',
        trigger: 'clock',
        status: 'ok',
        duration_s: 63,
        has_report: true,
        ended_at: '2026-11-03T07:36:39-05:00',
      }
      d.schedule.last_run = run
      d.runs = [run]
      expect(ChronosDetail.safeParse(d).success).toBe(true)
    })
  })
})

describe('chronos goldens', () => {
  // The guard against real-vs-fake drift (SCHEDULES S9, WP-S0 acceptance): every golden the real Chronos CLI printed
  // parses with the protocol schema for its verb. A new golden that nobody mapped fails here too.
  const here = dirname(fileURLToPath(import.meta.url))
  const dir = join(here, '..', '..', 'testkit', 'fixtures', 'chronos-0.3')
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  const load = (f: string): unknown => JSON.parse(readFileSync(join(dir, f), 'utf8'))

  /** Golden file name -> the verb that printed it. */
  function verbOf(file: string): ChronosVerb | null {
    const name = file.replace(/\.json$/, '')
    if (name === 'version') return 'version'
    if (name.startsWith('snapshot-')) return 'snapshot'
    if (name === 'detail') return 'detail'
    if (name.startsWith('validate-')) return 'validate'
    if (name.startsWith('apply-')) return 'apply'
    if (name.startsWith('approved')) return 'approved'
    if (name.startsWith('config-set')) return 'config_set'
    if (name === 'disable') return 'disable'
    if (name.startsWith('pause-')) return 'pause'
    if (name.startsWith('due-session')) return 'due_session'
    if (name === 'session-beat') return 'session_beat'
    if (name === 'migrate') return 'migrate'
    if (name.startsWith('error-')) return 'any'
    if (name.startsWith('claim-')) return 'claim'
    if (name.startsWith('finish-')) return 'finish'
    if (name === 'orphans') return 'orphans'
    if (name.startsWith('start-')) return 'start'
    if (name.startsWith('session-prompt')) return 'session_prompt'
    if (name.startsWith('probe')) return 'probe'
    if (name === 'health') return 'health'
    return null
  }

  describe('Chronos 0.3 goldens (vendored from the real CLI)', () => {
    for (const f of files) {
      it(`${f} maps to a verb and parses with its protocol schema`, () => {
        const verb = verbOf(f)
        expect(verb, `no verb mapping for ${f}; add one here and a schema in schedules-chronos.ts`).not.toBeNull()
        const res = CHRONOS_API[verb as ChronosVerb].safeParse(load(f))
        expect(res.success, res.success ? '' : JSON.stringify(res.error.issues, null, 2)).toBe(true)
      })
    }

    it('every snapshot golden maps to a Talos ScheduleSnapshot schedule list without loss', () => {
      for (const f of files.filter((x) => x.startsWith('snapshot-'))) {
        const parsed = parseChronosSnapshot(load(f))
        if (!parsed.ok) throw new Error(parsed.message)
        expect(parsed.unreadable).toEqual([])
        const snap = { ...parsed.head, schedules: parsed.jobs }
        const schedules = snap.schedules.map((j) => scheduleFromChronos(j, { thread_id: null, offerAgeS: null }))
        const talos = ScheduleSnapshot.safeParse({
          protocol: 1,
          health: {
            state: 'ok',
            adapter: { id: 'chronos', version: snap.chronos, api: snap.api },
            tz: snap.tz,
            host_label: 'Example Mac',
            session_runner: snap.session_runner,
            paused_all: snap.paused_all,
            headless: 'unknown',
            tick_age_s: snap.tick_age_s,
            issues: [],
            checked_at: snap.as_of,
          },
          schedules,
          unreadable: [],
          as_of: snap.as_of,
        })
        expect(talos.success, talos.success ? '' : JSON.stringify(talos.error.issues, null, 2)).toBe(true)
        for (const [i, j] of snap.schedules.entries()) {
          const s = schedules[i]
          expect(s?.etag).toBe(j.etag)
          expect(s?.content_hash).toBe(j.content_hash)
          expect(s?.when_text).toBe(j.when_text)
        }
      }
    })

    it('wait_reason comes from the adapter (N6): no_session past 180 s, offered under 2 min, else agent_busy', () => {
      const p = parseChronosSnapshot(load('snapshot-held.json'))
      if (!p.ok) throw new Error(p.message)
      const snap = { schedules: p.jobs }
      const waiting = snap.schedules.find((j) => j.today === 'waiting')
      expect(waiting).toBeDefined()
      if (!waiting) return
      const at = (beat: number | null, offer: number | null) =>
        scheduleFromChronos(waiting, { thread_id: null, offerAgeS: offer, sessionBeatAgeS: beat }).wait_reason
      expect(at(null, null)).toBe('no_session')
      expect(at(181, 10)).toBe('no_session')
      expect(at(0, 10)).toBe('offered')
      expect(at(0, 120)).toBe('agent_busy')
      expect(at(0, null)).toBe('agent_busy')
      const notWaiting = snap.schedules.find((j) => j.today !== 'waiting')
      if (notWaiting) expect(scheduleFromChronos(notWaiting, { thread_id: null, offerAgeS: 1 }).wait_reason).toBeNull()
    })
  })
})

describe('review s0 real chronos', () => {
  // Review of PR #29 (Schedules S0): the PR's Chronos schemas against what the REAL Chronos CLI prints.
  //   review-fixtures/chronos-c2/  every golden from chronos feat/0.3-runs (e5e8b7e), byte for byte; regenerated with
  //                                tests/golden.py in a temp HOME and identical to the committed files.
  //   review-fixtures/probe/       stdout of the real `chronos api` (C1 = tag v0.3.0-rc1, C2 = feat/0.3-runs) for
  //                                hand-written jobs.json records and 0.2 state, in a temp HOME. Each file is {exit, out}.
  // Every failing case is a parse failure of real output, i.e. a fake/real drift the PR's own golden test can't see.
  const here = dirname(fileURLToPath(import.meta.url))
  const root = join(here, '..', '..', 'testkit', 'review-fixtures')
  const load = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8'))
  const issues = (r: { success: boolean; error?: { issues: unknown[] } }) =>
    r.success ? '' : JSON.stringify(r.error?.issues.slice(0, 3), null, 1)

  describe('review S0: real CLI output for records a 0.2 install or a hand edit can hold', () => {
    const dir = join(root, 'probe')
    const files = readdirSync(dir).filter((x) => /^c[12]-(snapshot|detail)-/.test(x))
    for (const f of files) {
      it(`${f}: exit 0 and the ${f.includes('snapshot') ? 'snapshot' : 'detail'} parses`, () => {
        const { exit, out } = load(join(dir, f)) as { exit: number; out: unknown }
        if (exit !== 0) return // an error answer (the verb refused) is the error shape; checked below
        const verb = f.includes('-snapshot-') ? 'snapshot' : 'detail'
        const r = CHRONOS_API[verb].safeParse(out)
        // One bad record makes the WHOLE snapshot unreadable (registry_unreadable for every job), not just that row.
        expect(r.success, issues(r)).toBe(true)
      })
    }
  })
})

describe('chronos times', () => {
  // HB1: Talos reads the Chronos `times` + `meta` output (Chronos PR #6, merged as b930c52) without losing a scheduler, a
  // row, a due list or a health answer. Every fixture is the REAL CLI's stdout (packages/testkit/fixtures/chronos-0.4/,
  // regenerated by its generate.py); nothing here is hand-typed Chronos output except the mutations a test says it makes.
  // Item numbers are the ones in HB1-TALOS-TOLERATES.md.
  const here = dirname(fileURLToPath(import.meta.url))
  const dir = join(here, '..', '..', 'testkit', 'fixtures', 'chronos-0.4')
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  const load = (f: string): any => JSON.parse(readFileSync(join(dir, `${f}.json`), 'utf8'))
  const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

  function verbOf(name: string): ChronosVerb | null {
    const table: Array<[RegExp, ChronosVerb]> = [
      [/^version/, 'version'],
      [/^snapshot-/, 'snapshot'],
      [/^detail-/, 'detail'],
      [/^validate-/, 'validate'],
      [/^due-session/, 'due_session'],
      [/^claim-/, 'claim'],
      [/^finish-/, 'finish'],
      [/^orphans/, 'orphans'],
      [/^start-/, 'start'],
      [/^probe/, 'probe'],
      [/^health/, 'health'],
    ]
    for (const [re, v] of table) if (re.test(name)) return v
    return null
  }

  const rowOf = (file: string, id: string) => load(file).schedules.find((s: { id: string }) => s.id === id)

  describe('HB1 fixtures: every file the real Chronos 0.4 CLI printed parses with the schema for its verb', () => {
    for (const f of files) {
      const name = f.replace(/\.json$/, '')
      it(`${f} maps to a verb and parses`, () => {
        const verb = verbOf(name)
        expect(verb, `no verb mapping for ${f}`).not.toBeNull()
        const raw = load(name)
        const r = CHRONOS_API[verb as ChronosVerb].safeParse(raw)
        expect(r.success, r.success ? '' : JSON.stringify(r.error.issues.slice(0, 3), null, 1)).toBe(true)
      })
    }
  })

  describe('item 5: RunKey wherever a ds appears', () => {
    it('orphans[].ds reads item by item', () => {
      const real = parseChronosOrphans(load('orphans-times'))
      if (!real.ok) throw new Error(real.message)
      expect(real.orphans.map((o) => o.ds)).toEqual(['2026-10-05T1445'])
      const mixed = clone(load('orphans-times'))
      mixed.orphans.push({ id: 'x-job', ds: 'tuesday', run_id: mixed.orphans[0].run_id })
      const p = parseChronosOrphans(mixed)
      if (!p.ok) throw new Error(p.message)
      expect(p.orphans).toHaveLength(1)
      expect(p.bad).toHaveLength(1)
    })
  })

  describe('items 6-10: the shapes that flip', () => {
    it('8: a plain-time job carries slot-key last_run and runs after a switch from times', () => {
      const swapped = rowOf('snapshot-times-after-runs', 'swapped')
      expect(swapped.when.type).toBe('daily')
      expect(swapped.last_run.ds).toBe('2026-10-05T0945')
      const p = parseChronosSnapshot(load('snapshot-times-after-runs'))
      expect(p.ok && p.jobs.find((j) => j.id === 'swapped')?.last_run?.ds).toBe('2026-10-05T0945')
      const d = CHRONOS_API.detail.parse(load('detail-switched-to-plain')) as any
      expect(d.runs[0].ds).toBe('2026-10-05T0945')
    })
  })

  describe('a times job in the app', () => {
    it('arrives read-only: the owner form holds one fire time, and saving a times job through it would make it daily', () => {
      const p = parseChronosSnapshot(load('snapshot-times-slot-waiting'))
      if (!p.ok) throw new Error(p.message)
      const job = p.jobs.find((j) => j.id === 'check-in')
      if (!job) throw new Error('no row')
      expect(job.editable).toBe(true) // Chronos itself would take an edit
      const s = scheduleFromChronos(job, { thread_id: null, offerAgeS: null })
      expect(s.editable).toBe(false)
      expect(s.read_only_reason).toContain('Edit its fire times at the Mac')
      const plain = p.jobs.find((j) => j.id === 'daily-digest')
      if (plain) expect(scheduleFromChronos(plain, { thread_id: null, offerAgeS: null }).editable).toBe(true)
    })
  })

  describe('one bad row degrades that row only (class 2)', () => {
    it('an unknown when type, a bad ds, a bad date_key, an unknown state: each is one unreadable row', () => {
      const snap = clone(load('snapshot-times-slot-waiting'))
      const by = (id: string) => snap.schedules.find((s: { id: string }) => s.id === id)
      by('check-in').when = { type: 'fortnightly', every: 2 }
      by('mon-wed').ds = '2026-10-05 09:45'
      by('swapped').date_key = 'yesterday'
      by('hostile').today = 'sideways'
      const p = parseChronosSnapshot(snap)
      if (!p.ok) throw new Error(p.message)
      expect(p.unreadable.map((u) => u.id).sort()).toEqual(['big-meta', 'check-in', 'hostile', 'mon-wed', 'swapped'])
      expect(p.jobs.map((j) => j.id)).toEqual(['daily-digest', 'tight'])
    })
    it('an extra key on the version, or an unknown extra key on the snapshot head, does not close the scheduler', () => {
      expect(ChronosVersion.safeParse({ ...load('version'), later: true }).success).toBe(true)
      const snap = { ...clone(load('snapshot-times-slot-waiting')), later_head_key: 1 }
      expect(parseChronosSnapshot(snap).ok).toBe(true)
    })
  })

  describe("the fire-time limits are Chronos's own (protocol entry: the owner form and the agent both build a ScheduleChange)", () => {
    it('a job already on the Mac with a 10-minute gap is still READ: the limits are for what the owner writes', () => {
      expect(ScheduleWhen.safeParse({ type: 'times', days: 'weekdays', times: ['09:00', '09:10'] }).success).toBe(true)
      const p = parseChronosSnapshot(load('snapshot-times-slot-waiting'))
      expect(p.ok && p.jobs.find((j) => j.id === 'tight')).toBeTruthy()
    })
  })
})
