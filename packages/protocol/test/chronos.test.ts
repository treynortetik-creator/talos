// gate-reads: packages/testkit/review-fixtures/probe/* packages/testkit/fixtures/chronos-0.4/* apps/chronos/lib/chronoslib.py
// What the real scheduler prints still reads.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseChronosSnapshot, scheduleFromChronos } from '../src/index.ts'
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
  })
})

describe('chronos times', () => {
  // HB1: Talos reads the Chronos `times` + `meta` output without losing a scheduler, a row, a due list or a health answer. Every fixture is the REAL
  // CLI's stdout (packages/testkit/fixtures/chronos-0.4/); item numbers are the ones in HB1-TALOS-TOLERATES.md.
  const here = dirname(fileURLToPath(import.meta.url))
  const dir = join(here, '..', '..', 'testkit', 'fixtures', 'chronos-0.4')
  const load = (f: string) => JSON.parse(readFileSync(join(dir, `${f}.json`), 'utf8'))
  const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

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
  })
})

it('jobs from upgraded Macs remain readable in a successful CLI response', () => {
  const dir = join(import.meta.dirname, '../../testkit/review-fixtures/probe')
  for (const file of readdirSync(dir).filter((f) => /^c[12]-(snapshot|detail)-/.test(f))) {
    const { exit, out } = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    if (exit === 0)
      expect(
        (file.includes('-snapshot-') ? parseChronosSnapshot(out) : { ok: ChronosDetail.safeParse(out).success }).ok,
        file,
      ).toBe(true)
  }
})
