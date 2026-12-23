// A thread session whose turn ended on an API error or a refusal is found in its transcript (never on the screen), once, and only when
// the turn really ended there. The fixtures in test/fixtures/transcripts are REAL Claude Code records with every string value replaced
// by a placeholder (keys, kinds and order kept): auth-failed (a signed-out session), usage-limit (a 429 plan limit), retries-recovered
// (seven retries of a 503, then the turn went on). refusal.jsonl is Claude Code 2.1.332's own pair for a refusal, from a stripped sample
// of a real session: a `system` record `model_refusal_no_fallback` and the `assistant` record that carries `error: "invalid_request"`.
// Their ids and times are made up; tests that need "recent" records rewrite the time.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { WorkersFileT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { classify, type Episode, episodeKey, SessionErrorWatch } from '../src/router/session-error-watch.ts'
import { transcriptPath } from '../src/router/worker-context.ts'

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const fixture = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
const rowOf = (line: string) => JSON.parse(line) as Record<string, unknown>

const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const CWD = '/home/alex/project'
const tmps: string[] = []
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'sew-')))
  tmps.push(d)
  return d
}

type Entry = { state?: string; session_id?: string | null; limit_wait?: unknown; runtime?: 'cli' | 'sdk' }
const fileOf = (e: Entry = {}): WorkersFileT =>
  ({
    v: 1,
    supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
    threads: { trip: { state: 'live', session_id: SESSION, cwd: CWD, tmux: 't-trip', ...e } },
  }) as unknown as WorkersFileT

/** A watch over a temp Claude folder; `put` writes the session's transcript with an old mtime (the quiet window has passed). */
function setup(
  opts: {
    sinceMs?: number
    quietMs?: number
    ended?: boolean
    dedicated?: boolean
    raiseFails?: boolean
    unmarkThrows?: boolean
  } = {},
) {
  const claude = tmp()
  const path = transcriptPath(claude, CWD, SESSION)
  const raised: Episode[] = []
  const seen = new Set<string>()
  const warns: string[] = []
  const watch = new SessionErrorWatch({
    claudeDir: () => claude,
    now: () => Date.now(),
    sinceMs: opts.sinceMs ?? 0,
    ...(opts.quietMs !== undefined ? { quietMs: opts.quietMs } : {}),
    seen: (k) => seen.has(k),
    mark: (k) => void seen.add(k),
    ownerEndedSince: () => opts.ended === true,
    raise: async (e) => {
      if (opts.raiseFails) throw new Error('SQLITE_FULL: database or disk is full')
      raised.push(e)
    },
    unmark: (k) => {
      if (opts.unmarkThrows) throw new RangeError('Cannot use a closed database')
      seen.delete(k)
    },
    warn: (m) => void warns.push(m),
  })
  const put = (lines: string[], ageMs = 60_000) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${lines.join('\n')}\n`)
    const t = new Date(Date.now() - ageMs)
    utimesSync(path, t, t)
  }
  const dedicated = () => opts.dedicated !== false
  return { claude, path, raised, seen, warns, watch, put, dedicated }
}

/** The real signed-out record, and variants of it with other fields (a record of the same shape, another kind). */
const authError = () => fixture('auth-failed').at(-1) as string
const variant = (base: string, patch: (r: Record<string, unknown>) => void) => {
  const r = rowOf(base)
  patch(r)
  return JSON.stringify(r)
}
const rateLimit = () =>
  variant(fixture('usage-limit')[0] as string, (r) => {
    r.apiError = undefined
    r.quotaLimits = undefined
    r.uuid = '00000000-0000-4000-8000-0000000000aa'
  })
const user = (text = 'hello') =>
  JSON.stringify({
    type: 'user',
    uuid: '00000000-0000-4000-8000-0000000000bb',
    message: { role: 'user', content: text },
  })

describe('what counts as a turn that ended on an error', () => {
  test('a real signed-out record: one episode of kind auth', () => {
    const s = setup()
    s.put(fixture('auth-failed'))
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised).toHaveLength(1)
    expect(s.raised[0]).toMatchObject({ thread: 'trip', session: SESSION, found: { kind: 'auth' } })
  })

  test('a rate limit that is no plan limit (a 429): kind rate', () => {
    const s = setup()
    s.put([user(), rateLimit()])
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised.map((e) => e.found.kind)).toEqual(['rate'])
  })

  test('REFUSAL: stop_reason refusal with error invalid_request gets the refusal kind and category bio, not too big or other', () => {
    const [sys, asst] = fixture('refusal') as [string, string]
    const row = rowOf(asst)
    expect(row.error).toBe('invalid_request') // the real record carries it: the refusal must be decided FIRST
    expect(classify(row)).toEqual({ kind: 'refusal', refusal: 'biology' })
    // even with details that would read as "too big" if it were an ordinary invalid_request
    expect(
      classify(rowOf(variant(asst, (r) => void Object.assign(r, { errorDetails: 'prompt is too long' })))),
    ).toEqual({
      kind: 'refusal',
      refusal: 'biology',
    })
    const s = setup()
    s.put([user(), sys, asst])
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised).toHaveLength(1)
    expect(s.raised[0]?.found).toMatchObject({ kind: 'refusal', refusal: 'biology', uuid: rowOf(asst).uuid })
  })

  test('a usage limit (a plan limit) is skipped and remembered: another path owns it', () => {
    const s = setup()
    s.put(fixture('usage-limit').slice(0, 3)) // the error, then the queue records Claude Code writes after it
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised).toHaveLength(0)
    expect(s.seen.size).toBe(1)
  })
})

describe('records from a REAL claude 2.1.322 run against a local stub server (no real API)', () => {
  test('a 529 with one retry: the retry record is ignored, the final record is kind servers, and a last-prompt record after it does not hide it', () => {
    const rows = fixture('real-run-overloaded').map(rowOf)
    expect(rows.some((r) => r.type === 'system' && r.subtype === 'api_error')).toBe(true)
    expect(rows.at(-1)?.type).toBe('last-prompt')
    const s = setup()
    s.put(fixture('real-run-overloaded'))
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised.map((e) => e.found.kind)).toEqual(['servers'])
    // only the retry and what came before it: nothing yet
    const s2 = setup()
    s2.put(fixture('real-run-overloaded').slice(0, 4))
    s2.watch.tick(fileOf(), s2.dedicated)
    expect(s2.raised).toHaveLength(0)
  })
})

describe('what is NOT noticed', () => {
  test('retries and then the final error: one episode', () => {
    const s = setup()
    s.put([...fixture('retries-recovered').slice(0, 7), authError()])
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised).toHaveLength(1)
  })

  test('an error still inside the quiet window: nothing yet; once it has passed: one', () => {
    const s = setup({ quietMs: 8_000 })
    s.put(fixture('auth-failed'), 1_000)
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised).toHaveLength(0)
    const t = new Date(Date.now() - 20_000)
    utimesSync(s.path, t, t)
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised).toHaveLength(1)
  })

  test('a sidechain error record, a session that is not dedicated, one that is busy or has no session: nothing', () => {
    const side = variant(authError(), (r) => void Object.assign(r, { isSidechain: true }))
    const a = setup()
    a.put([user(), side])
    a.watch.tick(fileOf(), a.dedicated)
    const b = setup({ dedicated: false })
    b.put(fixture('auth-failed'))
    b.watch.tick(fileOf(), b.dedicated)
    const c = setup()
    c.put(fixture('auth-failed'))
    c.watch.tick(fileOf({ state: 'busy' }), c.dedicated)
    c.watch.tick(fileOf({ state: 'parked' }), c.dedicated)
    c.watch.tick(fileOf({ session_id: null }), c.dedicated)
    expect([a, b, c].map((s) => s.raised.length)).toEqual([0, 0, 0])
  })
})

describe('once, and across restarts', () => {
  test('the same record is offered once however often it is looked at, and not again by a new watch with the same memory', () => {
    const s = setup()
    s.put(fixture('auth-failed'))
    s.watch.tick(fileOf(), s.dedicated)
    s.watch.tick(fileOf(), s.dedicated)
    expect(s.raised).toHaveLength(1)
    const uuid = s.raised[0]?.found.uuid as string
    expect(s.seen.has(episodeKey('trip', uuid))).toBe(true)
    const again: Episode[] = []
    const restarted = new SessionErrorWatch({
      claudeDir: () => s.claude,
      now: () => Date.now(),
      sinceMs: 0,
      seen: (k) => s.seen.has(k),
      mark: (k) => void s.seen.add(k),
      ownerEndedSince: () => false,
      raise: async (e) => void again.push(e),
    })
    restarted.tick(fileOf(), s.dedicated)
    expect(again).toHaveLength(0)
  })
})
