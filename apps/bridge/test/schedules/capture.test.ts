// WP-S1 acceptance: the capture step (docs/SCHEDULES.md S9, N4). The committed captures are exactly what the real bridge
// produces against the real Chronos CLI today, and every captured card.create equals composeScheduleCard() of the same
// inputs (the capture script asserts that for each card it records, reading the inputs from Chronos itself).
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindingFrom, parseFrame, payloadHash } from '@talos-app/protocol'
import { CAPTURE_DIR, diffAgainstDisk, FLOW_NAMES, indexOf, writeCapture } from '../../scripts/capture-schedules.ts'
import { ChronosBox, longTimeouts, MON_0700_EDT } from './harness.ts'

longTimeouts()

type Captured = {
  scenario: string
  steps: Array<{
    received_by_bridge: Array<Record<string, unknown>>
    sent_by_bridge: Array<Record<string, unknown>>
    channel_notifications: Array<{ content: string; meta: Record<string, string> }>
  }>
}
const load = () =>
  readdirSync(CAPTURE_DIR)
    .filter((f) => /^\d\d-.*\.json$/.test(f))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(CAPTURE_DIR, f), 'utf8')) as Captured)

describe('capture:schedules', () => {
  test('the committed captures exist: every scenario of S9 steps 1-7', () => {
    expect(existsSync(CAPTURE_DIR)).toBe(true)
    const names = load().map((c) => c.scenario)
    for (const want of [
      'list-empty',
      'list-three-jobs',
      'get-detail-with-report',
      'patch-create',
      'patch-update',
      'patch-delete',
      'run-now',
      'control',
      'session-run',
      'hold-and-adopt',
      'errors',
    ])
      expect(
        names.some((n) => n.endsWith(want)),
        want,
      ).toBe(true)
  })

  test('every captured frame parses, every captured card verifies, and nothing identifies a machine or person', () => {
    let frames = 0
    for (const c of load()) {
      for (const s of c.steps) {
        for (const f of [...s.received_by_bridge, ...s.sent_by_bridge]) {
          frames++
          const dir = s.received_by_bridge.includes(f) ? 'relay_to_bridge' : 'bridge_to_relay'
          expect(parseFrame(f, { direction: dir }).ok, `${c.scenario}: ${String(f.type)} (${dir})`).toBe(true)
          if (f.type === 'card.create') {
            const card = (f as { card: Parameters<typeof bindingFrom>[0] }).card
            expect(card.payload_hash).toBe(payloadHash(bindingFrom(card)))
          }
        }
        for (const n of s.channel_notifications) {
          expect(Object.values(n.meta).every((v) => typeof v === 'string')).toBe(true)
          expect(Object.keys(n.meta).every((k) => /^[A-Za-z0-9_]+$/.test(k))).toBe(true)
        }
      }
    }
    expect(frames).toBeGreaterThan(40)
    const all = readdirSync(CAPTURE_DIR)
      .filter((f) => f.endsWith('.json')) // captured/search/ belongs to WP-V2
      .map((f) => readFileSync(join(CAPTURE_DIR, f), 'utf8'))
      .join('\n')
    expect(all).not.toMatch(/\/Users\/|\/home\/|\/private\/var|\/tmp\//)
  })

  // Re-running each scenario against the real bridge and Chronos is capture-flows-*.test.ts: one test per scenario, in three
  // files so they run side by side. What is left here is the index the full capture writes, which only describes them.
  // What a full `capture:schedules --check` checks besides each scenario's own file (capture-flows-*), so CI needs no run of it.
  test('no stale capture: every committed scenario file is one a scenario still makes', () => {
    const files = readdirSync(CAPTURE_DIR).filter((f) => f.endsWith('.json')) // captured/search and memory are others'
    expect(files.sort()).toEqual(['index.json', ...FLOW_NAMES.map((n) => `${n}.json`)].sort())
  })

  test('the --check comparison names a missing, a changed and a stale file (it is what fails the step)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-capture-diff-'))
    writeFileSync(join(dir, 'a.json'), 'same\n')
    writeFileSync(join(dir, 'b.json'), 'old\n')
    writeFileSync(join(dir, 'gone.json'), 'x\n')
    const files = { 'a.json': 'same\n', 'b.json': 'new\n', 'c.json': 'x\n' }
    expect(diffAgainstDisk(files, dir).sort()).toEqual(['b.json (differs)', 'c.json (missing)', 'gone.json (stale)'])
    // a part of the capture (--only) says nothing about the files it did not make
    expect(diffAgainstDisk(files, dir, { part: true }).sort()).toEqual(['b.json (differs)', 'c.json (missing)'])
  })

  // `--out <dir>` deleted every .json at the top of that folder. A whole capture now removes only the files an
  // earlier capture's own index.json names, so anything else in the folder stays.
  test('a whole capture into a folder leaves files it did not write, and removes only a scenario file its last index named', () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-capture-out-'))
    try {
      writeFileSync(join(dir, 'notes.json'), '{"mine":true}\n') // the owner's own file, unrelated to the capture
      const [a, b, c] = FLOW_NAMES.map((n) => `${n}.json`) as [string, string, string]
      const scenario = '{"steps":[]}\n'
      const first = { [a]: scenario, [b]: scenario }
      writeCapture({ ...first, 'index.json': indexOf(first, 'chronos 0.5.0') }, dir)
      const second = { [b]: scenario, [c]: scenario } // a's scenario was dropped since
      writeCapture({ ...second, 'index.json': indexOf(second, 'chronos 0.5.0') }, dir)
      expect(readdirSync(dir).sort()).toEqual([b, c, 'index.json', 'notes.json'].sort())
      expect(readFileSync(join(dir, 'notes.json'), 'utf8')).toBe('{"mine":true}\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a folder whose index.json the capture did not write is refused: nothing is written or removed there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-capture-foreign-'))
    try {
      const foreign = JSON.stringify({ scenarios: [{ file: 'notes.json' }] })
      writeFileSync(join(dir, 'index.json'), foreign)
      writeFileSync(join(dir, 'notes.json'), '{"mine":true}\n')
      const before = readdirSync(dir).sort()
      const scenario = '{"steps":[]}\n'
      const files = { [`${FLOW_NAMES[0]}.json`]: scenario }
      for (const part of [false, true])
        expect(() => writeCapture({ ...files, 'index.json': indexOf(files, 'chronos 0.5.0') }, dir, { part })).toThrow(
          /has an index\.json that capture:schedules did not write, so nothing was written there/,
        )
      // the command refuses before it captures anything, with that plain line
      const r = Bun.spawnSync(['bun', join(import.meta.dir, '../../scripts/capture-schedules.ts'), '--out', dir], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(r.exitCode).toBe(1)
      expect(r.stderr.toString()).toContain('did not write, so nothing was written there')
      expect(readdirSync(dir).sort()).toEqual(before)
      expect(readFileSync(join(dir, 'index.json'), 'utf8')).toBe(foreign)
      expect(readFileSync(join(dir, 'notes.json'), 'utf8')).toBe('{"mine":true}\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an own-looking index that names a path outside the folder removes nothing outside it', () => {
    const root = mkdtempSync(join(tmpdir(), 'talos-capture-forged-'))
    try {
      const dir = join(root, 'out')
      const outside = join(root, 'x.json')
      const elsewhere = join(root, 'elsewhere.json')
      writeFileSync(outside, 'keep\n')
      writeFileSync(elsewhere, 'keep\n')
      const own = JSON.parse(indexOf({}, 'chronos 0.5.0')) as { scenarios: unknown[] }
      own.scenarios = [{ file: '../x.json' }, { file: elsewhere }, { file: `${dir}/../x.json` }]
      writeCapture({ 'index.json': `${JSON.stringify(own)}\n` }, dir) // plants the forged index the next run reads
      const files = { [`${FLOW_NAMES[0]}.json`]: '{"steps":[]}\n' }
      writeCapture({ ...files, 'index.json': indexOf(files, 'chronos 0.5.0') }, dir)
      expect([readFileSync(outside, 'utf8'), readFileSync(elsewhere, 'utf8')]).toEqual(['keep\n', 'keep\n'])
      expect(readdirSync(root).sort()).toEqual(['elsewhere.json', 'out', 'x.json'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('capture:schedules --check --only <one scenario> exits 0 and says its file matches', () => {
    const r = Bun.spawnSync(
      [
        'bun',
        join(import.meta.dir, '../../scripts/capture-schedules.ts'),
        '--check',
        '--only',
        FLOW_NAMES[0] as string,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    expect({ code: r.exitCode, out: r.stdout.toString().trim() }).toEqual({
      code: 0,
      out: 'capture:schedules --check: 1 files match.',
    })
  }, 120_000)

  test('index.json is what a full capture writes for the committed scenarios: every one, in order, with its counts', () => {
    const scenarios = Object.fromEntries(
      FLOW_NAMES.map((n) => [`${n}.json`, readFileSync(join(CAPTURE_DIR, `${n}.json`), 'utf8')]),
    )
    const box = new ChronosBox(MON_0700_EDT)
    try {
      const chronos = box.cli(['--version']).out.trim()
      expect(readFileSync(join(CAPTURE_DIR, 'index.json'), 'utf8')).toBe(indexOf(scenarios, chronos))
    } finally {
      box.dispose()
    }
  })
})
