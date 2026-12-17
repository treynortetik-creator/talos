// compaction-guard's "last 3 days" counts calendar days, not 24 h steps (a DST day is 23 or 25 hours long)
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const HOOKS = resolve(import.meta.dirname, '../kit/hooks')

function carried(nowIso: string, tz: string, day: string): string {
  const a = mkdtempSync(join(tmpdir(), 'cg-'))
  mkdirSync(join(a, '.learnings'))
  writeFileSync(join(a, '.talos-version'), 'layout=1\n')
  writeFileSync(
    join(a, '.learnings', 'LEARNINGS.md'),
    `# LEARNINGS\n\n- ${day}: never round the totals table (yesterday-marker)\n`,
  )
  const py = `
import sys, time, datetime
fixed = datetime.datetime.fromisoformat(sys.argv[1]).timestamp()
time.time = lambda: fixed
sys.path.insert(0, ${JSON.stringify(HOOKS)})
import importlib.util
spec = importlib.util.spec_from_file_location("cg", ${JSON.stringify(`${HOOKS}/compaction-guard.py`)})
cg = importlib.util.module_from_spec(spec); spec.loader.exec_module(cg)
print("\\n".join(cg.corrections()))
`
  const r = spawnSync('python3', ['-c', py, nowIso], {
    cwd: a,
    encoding: 'utf8',
    env: { ...process.env, TZ: tz, HOME: join(a, 'home'), CLAUDE_PROJECT_DIR: a, XDG_STATE_HOME: join(a, 'state') },
  })
  expect(r.stderr).toBe('')
  return r.stdout
}

test('a correction logged yesterday is carried on an ordinary night', () => {
  expect(carried('2026-03-12T00:30:00-04:00', 'America/New_York', '2026-03-11')).toContain('yesterday-marker')
})

test('a correction logged yesterday is carried at 00:30 the night after spring forward', () => {
  expect(carried('2026-03-09T00:30:00-04:00', 'America/New_York', '2026-03-08')).toContain('yesterday-marker')
})

test('a correction from two days ago is carried at 23:30 on the fall-back day', () => {
  expect(carried('2026-11-01T23:30:00-05:00', 'America/New_York', '2026-10-30')).toContain('yesterday-marker')
})
