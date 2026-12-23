// scripts/spend.py (one machine's token spend from its Claude Code transcripts) and scripts/spend-summary.py (Lemnos: keeps
// each machine's line and prints the daily summary). A tracker only: nothing here blocks or slows work.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'spend-'))
  dirs.push(d)
  return d
}
const py = (
  script: string,
  args: string[],
  input?: string,
  o: { path?: string; cwd?: string; env?: Record<string, string> } = {},
) =>
  spawnSync('python3', ['-I', join(here, script), ...args], {
    encoding: 'utf8',
    input,
    cwd: o.cwd,
    env: { PATH: o.path ?? process.env.PATH ?? '', ...o.env },
  })

const usage = (i: number, cn: number, cr: number, o: number) => ({
  input_tokens: i,
  cache_creation_input_tokens: cn,
  cache_read_input_tokens: cr,
  output_tokens: o,
})
const turn = (id: string, ts: string, model: string, u: ReturnType<typeof usage>) =>
  JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage: u } })
const write = (p: string, text: string) => {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, text)
}

// One project with a session (two turns, one written twice as Claude Code does, one per content block) and two subagents;
// one turn outside the day; three project folders that are skipped.
const projects = () => {
  const root = tmp()
  const s = join(root, '-Users-me-Talos', 'sess1')
  write(
    `${s}.jsonl`,
    [
      turn('m1', '2026-11-11T10:00:00Z', 'claude-opus-5-5', usage(10, 100, 1000, 5)),
      turn('m1', '2026-11-11T10:00:01Z', 'claude-opus-5-5', usage(10, 100, 1000, 5)),
      turn('m2', '2026-11-11T11:00:00Z', 'claude-opus-5-5', usage(20, 200, 2000, 7)),
      turn('m0', '2026-11-10T23:59:59Z', 'claude-opus-5-5', usage(9999, 0, 0, 9999)),
      JSON.stringify({ type: 'user', timestamp: '2026-11-11T10:00:00Z', message: { content: 'hi' } }),
      'not json',
      '[1, 2]',
      'null',
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-11T10:00:00',
        message: { id: 'nz', usage: usage(7, 7, 7, 7) },
      }),
    ].join('\n'),
  )
  write(
    join(s, 'subagents', 'agent-a1.meta.json'),
    JSON.stringify({ agentType: 'general-purpose', name: 'lemnos-ci', description: 'd', model: 'opus' }),
  )
  write(
    join(s, 'subagents', 'agent-a1.jsonl'),
    turn('s1', '2026-11-11T12:00:00Z', 'claude-opus-5-5', usage(1, 2, 3, 4)),
  )
  write(
    join(s, 'subagents', 'deep', 'agent-a2.meta.json'),
    JSON.stringify({ agentType: 'Explore', description: 'd', model: 'sonnet' }),
  )
  write(
    join(s, 'subagents', 'deep', 'agent-a2.jsonl'),
    [
      turn('s2', '2026-11-11T13:00:00Z', 'claude-sonnet-4-6', usage(1, 1, 1, 1)),
      turn('s3', '2026-11-11T13:01:00Z', 'claude-sonnet-4-6', usage(1, 1, 1, 1)),
    ].join('\n'),
  )
  for (const skip of ['-private-tmp-x', 'a-scratchpad-b', '-Users-me--cache-talos-ci-tmp-lemnos-d1'])
    write(join(root, skip, 's.jsonl'), turn('x', '2026-11-11T10:00:00Z', 'claude-opus-5-5', usage(5, 5, 5, 5)))
  return root
}
const DAY = ['--days', '1', '--until', '2026-11-12']

describe('spend.py: one machine, the previous UTC day', () => {
  it('--json: a stable, versioned shape; each message counted once; skipped folders and other days left out', () => {
    const r = py('spend.py', [...DAY, '--json', '--root', projects(), '--machine', 'lemnos'])
    expect(r.status, r.stderr).toBe(0)
    const j = JSON.parse(r.stdout)
    expect(j.schema).toBe('talos-spend/1')
    expect(j.machine).toBe('lemnos')
    expect(j.window).toEqual({ start: '2026-11-11T00:00:00Z', end: '2026-11-12T00:00:00Z', days: 1 })
    expect(j.by).toBe('agent')
    expect(j.total).toEqual({ runs: 3, turns: 5, input: 33, cache_new: 304, cache_read: 3005, output: 18 })
    expect(j.rows).toEqual([
      { key: 'main', runs: 1, turns: 2, input: 30, cache_new: 300, cache_read: 3000, output: 12 },
      { key: 'lemnos-ci', runs: 1, turns: 1, input: 1, cache_new: 2, cache_read: 3, output: 4 },
      { key: 'Explore', runs: 1, turns: 2, input: 2, cache_new: 2, cache_read: 2, output: 2 },
    ]) // most tokens first
  })
})

describe('spend-summary.py: Lemnos keeps each line and posts one summary', () => {
  const line = (machine: string, input: number) =>
    JSON.stringify({
      schema: 'talos-spend/1',
      machine,
      window: { start: '2026-11-11T00:00:00Z', end: '2026-11-12T00:00:00Z', days: 1 },
      by: 'agent',
      rows: [],
      total: { runs: 2, turns: 4, input, cache_new: 1_500_000, cache_read: 20_000_000, output: 300_000 },
    })
  const jobs = (d: string) => {
    const f = join(d, 'jobs.json')
    writeFileSync(
      f,
      JSON.stringify([
        { runner_name: 'm5-max', started_at: '2026-11-11T10:00:00Z', completed_at: '2026-11-11T10:30:00Z' },
        { runner_name: 'm5-max-2', started_at: '2026-11-11T11:00:00Z', completed_at: '2026-11-11T11:15:00Z' },
        { runner_name: 'titan', started_at: '2026-11-11T11:00:00Z', completed_at: '2026-11-11T11:02:30Z' },
        { runner_name: 'titan', started_at: '2026-11-11T12:00:00Z', completed_at: null },
        { runner_name: null, started_at: '2026-11-11T12:00:00Z', completed_at: '2026-11-11T12:09:00Z' },
      ]),
    )
    return f
  }
  const setup = () => {
    const d = tmp()
    return { d, dir: join(d, 'spend'), tsv: join(d, 'logs', 'spend.tsv'), jobs: jobs(d) }
  }
  const summarize = (s: ReturnType<typeof setup>) =>
    py('spend-summary.py', [
      'summarize',
      '--date',
      '2026-11-11',
      '--dir',
      s.dir,
      '--tsv',
      s.tsv,
      '--jobs-file',
      s.jobs,
      '--machines',
      'lemnos,delphi,titan',
    ])
  const tsvRows = (s: ReturnType<typeof setup>) =>
    readFileSync(s.tsv, 'utf8')
      .trimEnd()
      .split('\n')
      .map((l) => l.split('\t'))

  it('a machine with no line by summary time shows as "no report", never 0; job minutes come from the jobs', () => {
    const s = setup()
    py('spend-summary.py', ['receive', '--dir', s.dir], line('lemnos', 1_200_000))
    const r = summarize(s)
    expect(r.status, r.stderr).toBe(0)
    const out = r.stdout.trim()
    expect(out.split('\n')).toHaveLength(1)
    expect(out).toMatch(/^spend 2026-11-11 UTC: /)
    expect(out).toContain('lemnos 2 runs, in 1.2M, cache 1.5M new / 20.0M read, out 0.3M, 45 job-min')
    expect(out).toContain('delphi no report')
    expect(out).toContain('titan no report, 2.5 job-min')
    expect(out).not.toMatch(/delphi[^·]*\b0 runs/)
    expect(out).toMatch(/\(raw tokens, not plan usage\)$/)
    const rows = tsvRows(s)
    expect(rows.map((x) => [x[0], x[1], x[2]])).toEqual([
      ['2026-11-11', 'lemnos', 'report'],
      ['2026-11-11', 'delphi', 'no report'],
      ['2026-11-11', 'titan', 'no report'],
    ])
    expect(rows[1]?.slice(3, 9)).toEqual(['', '', '', '', '', ''])
  })
})
