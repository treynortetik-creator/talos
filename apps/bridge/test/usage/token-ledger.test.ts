import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
const sum = (t: { input: number; cacheNew: number; cacheRead: number; output: number }) =>
  t.input + t.cacheNew + t.cacheRead + t.output

describe('a bridge restart', () => {
  it('keeps the totals and the read positions: a new ledger on the same home has the same numbers and reads only what is new', async () => {
    const home = dir()
    const f = join(home, 'proj', `${SESSION}.jsonl`)
    writeLines(f, [
      assistantLine({ msg: 1, at: '2026-08-01T10:00:00Z', entrypoint: 'cli' }),
      assistantLine({ msg: 2, at: '2026-08-01T10:01:00Z', entrypoint: 'cli' }),
    ])
    await open(home).backfill('t1', [f])
    const again = open(home) // the bridge restarted
    expect(again.totals().total.turns).toBe(2)
    expect(sum(again.totals().total)).toBe(30)
    appendLines(f, [assistantLine({ msg: 3, at: '2026-08-01T10:02:00Z', entrypoint: 'cli' })])
    const r = await again.backfill('t1', [f])
    expect(r.read).toBe(1) // resumed: msg 1 and 2 were not read again
    expect(again.totals().total.turns).toBe(3)
    expect(sum(again.totals().total)).toBe(45)
  })
})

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
    l.recordLive(live({ input: 16, cacheNew: 0, cacheRead: 0, output: 12 })) // the same turn, as the result reported it
    await l.backfill('t1', [f])
    const t = l.totals()
    expect(t.total).toMatchObject({ turns: 1, input: 16, output: 12 })
    expect(t.byRuntime.sdk.turns).toBe(1)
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
    l.recordLive({
      key: 'r',
      thread: 't1',
      sessionId: SESSION,
      startMs: Date.parse('2026-08-01T08:59:00Z'),
      endMs: Date.parse('2026-08-01T09:01:00Z'),
      tokens: { input: 7, cacheNew: 0, cacheRead: 0, output: 0 },
    })
    await l.backfill('t1', [f])
    await l.backfill('t1', [f]) // and a second pass changes nothing
    const t = l.totals()
    expect(t.byRuntime.cli).toMatchObject({ turns: 3, input: 25 })
    expect(t.byRuntime.sdk).toMatchObject({ turns: 1, input: 7 })
    expect(t.total.turns).toBe(4)
  })
})

describe('the file and overlapping scans', () => {
  it('moves an unreadable ledger file aside instead of writing over it, and says so', async () => {
    const home = dir()
    writeFileSync(join(home, LEDGER_FILE), '{"v":1,"records":')
    const audits: string[] = []
    const l = new TokenLedger({ home, now: () => NOW, audit: (e) => void audits.push(e) })
    expect(l.status().setAside).toBe(true)
    expect(audits).toEqual(['token_ledger_set_aside'])
    expect(readFileSync(join(home, `${LEDGER_FILE}.bad`), 'utf8')).toBe('{"v":1,"records":')
    expect(existsSync(join(home, LEDGER_FILE))).toBe(false)
  })
})
