// The ledger's per-runtime totals against scripts/spend.py --by runtime (read only) over one recorded day of fixture transcripts.
import { afterEach, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { backfillAllThreads, sessionTranscriptFiles } from '../../src/usage/ledger-backfill.ts'
import { TokenLedger } from '../../src/usage/token-ledger.ts'
import { assistantLine, SESSION, SESSION_B, tmpDir, writeLines } from './fixtures.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SPEND = join(import.meta.dir, '..', '..', '..', '..', 'scripts', 'spend.py')
const DAY = '2026-08-01'
const at = (hms: string) => `${DAY}T${hms}Z`
const ids = { cli: 'aaaaaaaa-0000-4000-8000-0000000000c1', mixed: SESSION, sdk: SESSION_B }

function recordedDay(root: string) {
  const proj = join(root, 'projects', '-home-alex-trip')
  let n = 0
  const m = (l: Omit<Parameters<typeof assistantLine>[0], 'msg'>) => assistantLine({ ...l, msg: ++n })
  writeLines(join(proj, `${ids.cli}.jsonl`), [
    m({
      at: at('08:00:00'),
      session: ids.cli,
      entrypoint: 'cli',
      input: 1200,
      cacheRead: 40000,
      cacheNew: 900,
      output: 300,
    }),
    m({
      at: at('08:10:00'),
      session: ids.cli,
      entrypoint: 'cli',
      input: 800,
      cacheRead: 52000,
      cacheNew: 100,
      output: 650,
    }),
  ])
  // a session resumed across a switch: terminal first, then the SDK runner, with one message written as several lines
  const repeated = {
    at: at('10:00:00'),
    session: ids.mixed,
    entrypoint: 'sdk-ts',
    input: 500,
    cacheRead: 9000,
    output: 240,
  }
  const dup = m(repeated)
  writeLines(join(proj, `${ids.mixed}.jsonl`), [
    m({ at: at('09:00:00'), session: ids.mixed, entrypoint: 'cli', input: 300, cacheRead: 7000, output: 90 }),
    dup,
    dup,
    m({ at: at('10:30:00'), session: ids.mixed, input: 450, cacheRead: 9500, cacheNew: 60, output: 410 }),
  ])
  writeLines(join(proj, ids.mixed, 'subagents', 'agent-1.jsonl'), [
    m({ at: at('10:05:00'), session: ids.mixed, entrypoint: 'sdk-ts', input: 90, cacheRead: 1000, output: 70 }),
  ])
  writeLines(join(proj, `${ids.sdk}.jsonl`), [
    m({
      at: at('12:00:00'),
      session: ids.sdk,
      entrypoint: 'sdk-ts',
      input: 2000,
      cacheRead: 30000,
      cacheNew: 4000,
      output: 800,
    }),
    // outside the day: neither side counts it
    m({ at: '2026-08-02T00:00:01Z', session: ids.sdk, entrypoint: 'sdk-ts', input: 999, output: 999 }),
  ])
  return proj
}

describe('the ledger against scripts/spend.py --by runtime', () => {
  it('agrees within 5% per runtime and channel over one recorded day (live SDK turns included once)', async () => {
    const root = tmpDir()
    dirs.push(root)
    const home = join(root, 'home')
    recordedDay(root)
    const files = await sessionTranscriptFiles([join(root, 'projects')], Object.values(ids))
    expect(files.length).toBe(4) // three sessions and one subagent file
    const ledger = new TokenLedger({ home, now: () => Date.parse(`${DAY}T23:00:00Z`) })
    // the SDK runner also saw the 12:00 turn end live, with the numbers its result carried
    ledger.recordLive({
      key: 'r1',
      thread: 't2',
      sessionId: ids.sdk,
      startMs: Date.parse(at('11:59:00')),
      endMs: Date.parse(at('12:01:00')),
      tokens: { input: 2000, cacheNew: 4000, cacheRead: 30000, output: 800 },
    })
    await ledger.backfill('t1', files.slice(0, 3))
    await ledger.backfill('t2', files.slice(3))
    const win = { sinceMs: Date.parse(`${DAY}T00:00:00Z`), untilMs: Date.parse('2026-08-02T00:00:00Z') }
    const mine = ledger.totals(win).byRuntime

    const run = Bun.spawnSync(
      [
        'python3',
        '-I',
        SPEND,
        '--root',
        join(root, 'projects'),
        '--by',
        'runtime',
        '--json',
        '--machine',
        'test',
        '--until',
        '2026-08-02',
        '--days',
        '1',
        '--sdk-workers',
        join(root, 'none.json'),
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    expect(run.exitCode).toBe(0)
    const rows = JSON.parse(run.stdout.toString()).rows as Array<Record<string, number | string>>
    for (const runtime of ['cli', 'sdk'] as const) {
      const row = rows.find((r) => r.key === runtime)
      expect(row).toBeDefined()
      const want = {
        input: row?.input,
        cacheNew: row?.cache_new,
        cacheRead: row?.cache_read,
        output: row?.output,
      } as Record<string, number>
      for (const ch of ['input', 'cacheNew', 'cacheRead', 'output'] as const) {
        const got = mine[runtime][ch]
        expect(Math.abs(got - (want[ch] as number))).toBeLessThanOrEqual((want[ch] as number) * 0.05)
      }
      expect(mine[runtime].turns).toBe(row?.turns as number)
    }
    expect(mine.cli.turns).toBe(3)
    expect(mine.sdk.turns).toBe(4)
  })
})

describe('finding a thread’s transcripts and filling the ledger from workers.json', () => {
  it('finds a session’s file and its subagents’ files under any projects folder, and no neighbour’s', async () => {
    const root = tmpDir()
    dirs.push(root)
    recordedDay(root)
    const mine = await sessionTranscriptFiles([join(root, 'projects')], [ids.mixed])
    expect(mine.map((p) => p.slice(join(root, 'projects').length)).sort()).toEqual([
      `/-home-alex-trip/${ids.mixed}.jsonl`,
      `/-home-alex-trip/${ids.mixed}/subagents/agent-1.jsonl`,
    ])
    expect(await sessionTranscriptFiles([join(root, 'projects')], ['not-a-session-id'])).toEqual([])
  })

  it('reads the sessions each thread names, in workers.json (a pane) and sdk-workers.json (the runner): a restart gets the totals back', async () => {
    const root = tmpDir()
    dirs.push(root)
    const home = join(root, 'home')
    recordedDay(root)
    const base = {
      state: 'parked',
      previous_ids: [],
      pane_pid: 0,
      model: 'inherit',
      started_at: null,
      last_turn_at: null,
      parked_at: null,
      restarts: [],
      error: null,
    }
    writeLines(join(home, 'config.json'), [
      JSON.stringify({
        default_thread: 'general',
        dedicated: { enabled: true },
        threads: [
          { id: 'pane', name: 'pane' },
          { id: 'runner', name: 'runner', session: 'dedicated', runtime: 'sdk' },
        ],
      }),
    ])
    writeLines(join(home, 'workers.json'), [
      JSON.stringify({
        v: 1,
        supervisor: { pid: 7, heartbeat_at: '2026-08-01T22:00:00.000Z', workers_supported: true },
        threads: { pane: { ...base, session_id: ids.cli, tmux: 't-pane', cwd: '/home/alex/trip' } },
      }),
    ])
    writeLines(join(home, 'sdk-workers.json'), [
      JSON.stringify({
        v: 1,
        threads: {
          runner: {
            ...base,
            session_id: ids.mixed,
            previous_ids: [ids.sdk],
            tmux: 't-runner',
            cwd: '/home/alex/trip',
            runtime: 'sdk',
          },
        },
      }),
    ])
    const ledger = new TokenLedger({ home, now: () => Date.parse(`${DAY}T23:00:00Z`) })
    const audits: string[] = []
    const deps = { ledger, home, roots: () => [join(root, 'projects')], audit: (e: string) => void audits.push(e) }
    await backfillAllThreads(deps)
    expect(audits).toEqual([])
    const day = { sinceMs: Date.parse(`${DAY}T00:00:00Z`), untilMs: Date.parse('2026-08-02T00:00:00Z') }
    expect(ledger.totals(day).total.turns).toBe(7)
    expect(ledger.totals({ ...day, thread: 'pane' }).total.turns).toBe(2)
    // a restart: a new ledger on the same home, and the pass again, give the same numbers
    const after = new TokenLedger({ home, now: () => Date.parse(`${DAY}T23:00:00Z`) })
    await backfillAllThreads({ ...deps, ledger: after })
    expect(after.totals(day).total).toEqual(ledger.totals(day).total)
  })
})
