import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { backfillAllThreads } from '../../src/usage/ledger-backfill.ts'
import { LEDGER_FILE, TokenLedger } from '../../src/usage/token-ledger.ts'
import { appendLines, assistantLine, SESSION, tmpDir, writeLines } from './fixtures.ts'

const dirs: string[] = []
const dir = () => {
  const d = tmpDir()
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const NOW = Date.parse('2026-08-01T12:00:00Z')
const open = (home: string) => new TokenLedger({ home, now: () => NOW })

describe('one turn seen live and again in the transcript', () => {
  const live = (tokens: { input: number; cacheNew: number; cacheRead: number; output: number }) => ({
    key: 'result-1',
    thread: 't1',
    sessionId: SESSION,
    startMs: Date.parse('2026-08-01T10:00:00Z'),
    endMs: Date.parse('2026-08-01T10:00:30Z'),
    tokens,
  })
  const turnLines = [
    assistantLine({ msg: 1, at: '2026-08-01T10:00:05Z', entrypoint: 'sdk-ts', input: 10, output: 4 }),
    assistantLine({ msg: 2, at: '2026-08-01T10:00:20Z', entrypoint: 'sdk-ts', input: 6, output: 8 }),
  ]

  it('counts once: the larger of the live total and the transcript lines of its window, per channel', async () => {
    const home = dir()
    const f = join(home, 'proj', `${SESSION}.jsonl`)
    writeLines(f, turnLines)
    const l = open(home)
    await l.recordLive(live({ input: 16, cacheNew: 0, cacheRead: 0, output: 12 })) // the same turn, as the result reported it
    await l.backfill('t1', [f])
    const t = await l.totals()
    expect(t.total).toMatchObject({ turns: 1, input: 16, output: 12 })
    expect(t.byRuntime.sdk.turns).toBe(1)
    const restarted = open(home)
    await restarted.backfill('t1', [f])
    expect((await restarted.totals()).total).toEqual(t.total)
  })
})

describe('a thread that switches between cli and sdk in a day', () => {
  it('counts each turn once, by the runtime its own line names; cli turns come from the transcript alone', async () => {
    const home = dir()
    const f = join(home, 'proj', `${SESSION}.jsonl`)
    writeLines(f, [
      assistantLine({ msg: 1, at: '2026-08-01T08:00:00Z', entrypoint: 'cli', input: 10, output: 0 }),
      assistantLine({ msg: 2, at: '2026-08-01T08:05:00Z', input: 10, output: 0 }), // names none: still the terminal's
      assistantLine({ msg: 3, at: '2026-08-01T09:00:00Z', entrypoint: 'sdk-ts', input: 7, output: 0 }),
      assistantLine({ msg: 4, at: '2026-08-01T10:00:00Z', entrypoint: 'cli', input: 5, output: 0 }),
    ])
    const l = open(home)
    await l.recordLive({
      key: 'r',
      thread: 't1',
      sessionId: SESSION,
      startMs: Date.parse('2026-08-01T08:59:00Z'),
      endMs: Date.parse('2026-08-01T09:01:00Z'),
      tokens: { input: 7, cacheNew: 0, cacheRead: 0, output: 0 },
    })
    await l.backfill('t1', [f])
    await l.backfill('t1', [f]) // and a second pass changes nothing
    const t = await l.totals()
    expect(t.byRuntime.cli).toMatchObject({ turns: 3, input: 25 })
    expect(t.byRuntime.sdk).toMatchObject({ turns: 1, input: 7 })
    expect(t.total.turns).toBe(4)
  })
})

describe('the file and overlapping scans', () => {
  it('takes over the one file of an older Talos: nothing counted twice or lost, and a line a crash cut off is skipped', async () => {
    const home = dir()
    const tokens = { input: 1, cacheNew: 0, cacheRead: 0, output: 0 }
    const turn = (key: string) => ({ key, thread: 't1', sessionId: SESSION, startMs: NOW - 1, endMs: NOW, tokens })
    const records = { a: { t: NOW - 5000, s: SESSION, r: 'cli', c: tokens, th: 't1' } }
    const whole = JSON.stringify({ v: 1, records, live: [{ ...turn('one'), turn: 7 }], files: {}, turns: { t1: 7 } })
    writeFileSync(join(home, LEDGER_FILE), whole)
    expect(await open(home).recordLive(turn('two'))).toBe(8)
    appendLines(join(home, 'token-ledger', '2026-08-01.jsonl'), ['{"live":{"key":"th'])
    expect(await open(home).recordLive(turn('three'))).toBe(9)
    expect((await open(home).totals()).total).toMatchObject({ turns: 4, input: 4 })
    expect(readFileSync(join(home, LEDGER_FILE), 'utf8')).toBe(whole) // for an older Talos put back
  })

  it('reads the transcripts again after a file was set aside, also when it is stopped before that', async () => {
    const home = dir()
    const f = join(home, 'proj', `${SESSION}.jsonl`)
    writeLines(f, [assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z', entrypoint: 'cli' })])
    await open(home).backfill('t1', [f])
    writeFileSync(join(home, LEDGER_FILE), '{"v":1,') // its records are lost, the position in today's file is not
    expect((await open(home).status()).setAside).toBe(true) // and stopped here
    expect((await open(home).backfill('t1', [f])).read).toBe(1)
  })
})

it('a pass looks through the project folders once for all threads, and gives each thread its own files', async () => {
  const home = dir()
  const root = join(home, 'projects')
  const [a, b, gone, other] = [1, 2, 3, 4].map((n) => `${SESSION.slice(0, -1)}${n}`) as [string, string, string, string]
  const files = [`p1/${a}.jsonl`, `p1/${a}/subagents/h.jsonl`, `p2/${a}.jsonl`, `p2/${b}/subagents/h.jsonl`]
  for (const f of [...files, `p2/${other}.jsonl`]) writeLines(join(root, f), ['{}\n'])
  mkdirSync(join(root, 'p2', `${gone}.jsonl`)) // a folder is no transcript
  const base = { state: 'live', tmux: 't-x', cwd: '/x' }
  const supervisor = { pid: 1, heartbeat_at: new Date(NOW).toISOString() }
  const threads = { t1: { ...base, session_id: a, previous_ids: [gone] }, t2: { ...base, session_id: b } }
  writeFileSync(join(home, 'workers.json'), JSON.stringify({ v: 1, supervisor, threads }))
  const got = new Map<string, readonly string[]>()
  const ledger = open(home)
  ledger.backfill = async (id, f) => (got.set(id, [...f].sort()), { read: 0, skippedLines: 0, unreadableFiles: 0 })
  let looks = 0
  await backfillAllThreads({ ledger, home, roots: () => (looks++, [root]), audit: () => {} })
  const all = files.map((f) => join(root, f)).sort()
  expect([looks, got.get('t1'), got.get('t2')]).toEqual([1, all.slice(0, 3), all.slice(3)])
})
