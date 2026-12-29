import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId, newUlid, PROBLEM_LIMITS, type ProblemT, sha256Hex } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { loadEnv } from '../src/config.ts'
import { nullLogger } from '../src/log.ts'
import { cmdErrors } from '../src/problems/cli.ts'
import { ProblemService, SCREENSHOT_TRIES } from '../src/problems/service.ts'
import { problemDirs } from '../src/problems/store.ts'
import { refusedForWorkers } from '../src/worker/cli-refusal.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const CANARY = 'CANARY-card-text-4417'

function problem(over: Partial<ProblemT> = {}): ProblemT {
  const base: ProblemT = {
    id: newUlid(),
    source: 'web',
    kind: 'auto',
    fingerprint: 'a'.repeat(32),
    at: '2026-11-02T10:00:00.000Z',
    name: 'TypeError',
    message: 'x is not a function',
    frames: [{ fn: 'render', file: 'assets/index.js', line: 10, col: 4 }],
    versions: { app: '1.2.3', protocol: '1' },
    device: 'browser',
    routes: ['thread'],
    truncated: false,
  }
  return { ...base, ...over }
}

const item = (p: ProblemT) => ({ type: 'problem.item', id: p.id, problem: p })
const open = (home: string) => {
  try {
    return readdirSync(problemDirs(home).open).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
}
const readOpen = (home: string, f: string) => JSON.parse(readFileSync(join(problemDirs(home).open, f), 'utf8'))
const consumed = (hh: Harness, id: string) =>
  hh.relay.rec.of('ack', 'from_bridge').some((a) => a.ref === id && (a as { stage?: string }).stage === 'consumed')
const systemRows = (hh: Harness) => {
  const seen = new Set<string>()
  for (const r of hh.relay.rec.of('reply', 'from_bridge')) {
    if (r.message.author === 'system') seen.add(r.message.id)
  }
  return seen.size
}

describe('problem.item on a live bridge', () => {
  test('files under problems/open as a 0600 file marked external, answers consumed after, wakes nobody', async () => {
    h = await startHarness()
    const p = problem()
    h.relay.sendToBridge(item(p), { durable: true })
    await waitFor(() => consumed(h as Harness, p.id), 5000, 'consumed')
    const files = open(h.home)
    expect(files).toHaveLength(1)
    const path = join(problemDirs(h.home).open, files[0] as string)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const rec = readOpen(h.home, files[0] as string)
    expect(rec).toMatchObject({ v: 1, trust: 'external', source: 'web', kind: 'auto', count: 1, name: 'TypeError' })
    expect(rec.fingerprint).toBe(`${files[0]}`.replace('.json', ''))
    expect(h.notes).toHaveLength(0) // no ctx.emit: the agent is not told
    await waitFor(() => systemRows(h as Harness) === 1, 5000, 'one inbox notice')
  })

  test('a write that fails is NOT consumed (the relay keeps it) and is told as a warning; fixed, the resend files it', async () => {
    h = await startHarness()
    const warn = spyOn(h.bridge.ctx.log, 'warn')
    const errors = spyOn(h.bridge.ctx.log, 'error')
    // a plain file where the folder should be: every write under it fails
    writeFileSync(join(h.home, 'problems'), 'in the way')
    const p = problem()
    h.relay.sendToBridge(item(p), { durable: true })
    await waitFor(
      () => warn.mock.calls.some((c) => String(c[0]) === 'problem not filed'),
      t(5000),
      'the not-filed warning',
    )
    expect(consumed(h, p.id)).toBe(false)
    expect(warn.mock.calls.some((c) => String(c[0]) === 'problem not filed')).toBe(true)
    expect(errors.mock.calls.length).toBe(0)
    const { rmSync } = await import('node:fs')
    rmSync(join(h.home, 'problems'))
    h.relay.sendToBridge(item(p), { durable: true }) // what the relay's own resend does
    await waitFor(() => consumed(h as Harness, p.id), 5000, 'consumed after the fix')
    expect(open(h.home)).toHaveLength(1)
  })
})

function service(
  home: string,
  clock = fakeClock(),
  over: Partial<ConstructorParameters<typeof ProblemService>[0]> = {},
) {
  const notices: string[] = []
  const warns: string[] = []
  const log = { ...nullLogger, warn: (m: string) => void warns.push(m) }
  const svc = new ProblemService({
    home,
    clock,
    log,
    timezone: () => 'Etc/GMT+5',
    bridgeVersion: '0.0.0-test',
    notice: async (t) => void notices.push(t),
    ...over,
  })
  return { svc, notices, warns, clock }
}

test('an owner report is filed even when the folder is full of open problems; an automatic one is still refused', async () => {
  const home = tempHome()
  const { svc } = service(home)
  const d = problemDirs(home)
  mkdirSync(d.open, { recursive: true })
  for (let i = 0; i < PROBLEM_LIMITS.files; i++)
    writeFileSync(join(d.open, `${(i + 1000).toString(16).padStart(32, '0')}.json`), JSON.stringify({ v: 1 }))
  await svc.onItem(problem({ message: 'an automatic one, refused' }))
  expect(open(home)).toHaveLength(PROBLEM_LIMITS.files)
  const mine = problem({
    kind: 'owner',
    source: 'web',
    message: 'the owner pressed Report a problem',
    steps: 'I tapped Send',
  })
  expect(await svc.onItem(mine)).toBe('done')
  expect(open(home)).toHaveLength(PROBLEM_LIMITS.files + 1)
  const filed = open(home)
    .map((f) => readOpen(home, f))
    .find((x) => x.kind === 'owner')
  expect(filed?.steps).toBe('I tapped Send')
})

describe('a report picture that cannot be fetched is not lost', () => {
  const PNG = Buffer.from('not-really-a-png-but-bytes')
  const shotRef = (over: Partial<NonNullable<ProblemT['screenshot']>> = {}) => ({
    media_id: newId('md'),
    kind: 'image' as const,
    role: 'attachment' as const,
    mime: 'image/png',
    name: 'screenshot.png',
    size: PNG.length,
    sha256: sha256Hex(new Uint8Array(PNG)),
    ...over,
  })
  const withShot = () =>
    problem({ kind: 'owner', steps: 'look', name: 'Report', message: 'ugly', screenshot: shotRef() })
  /** A fetch that fails the first `failures` times, then hands out the bytes. */
  function fetcher(home: string, failures: number) {
    let calls = 0
    const path = join(home, 'fetched.png')
    return {
      calls: () => calls,
      fetchScreenshot: async () => {
        calls++
        if (calls <= failures) throw new Error('relay unreachable')
        writeFileSync(path, PNG)
        return { path }
      },
    }
  }

  test('a copy filed without its picture takes it when the report comes again with it; a complete copy stays a duplicate', async () => {
    const home = tempHome()
    const lost = service(home, fakeClock(), fetcher(home, 1000))
    const p = withShot()
    for (let i = 1; i < SCREENSHOT_TRIES; i++) await lost.svc.onItem(p)
    expect(await lost.svc.onItem(p)).toBe('done')
    const file = open(home)[0] as string
    expect(readOpen(home, file).screenshot_unavailable).toBe(true)
    // the same report, sent again by an operator, and the picture is there this time
    const fixed = service(home, fakeClock(), fetcher(home, 0))
    expect(await fixed.svc.onItem(p)).toBe('done')
    expect(open(home)).toEqual([file]) // the same problem, not a second file
    const rec = readOpen(home, file)
    expect(rec.count).toBe(1)
    expect(rec.screenshot_unavailable).toBeUndefined()
    expect(rec.screenshot_unavailable_reason).toBeUndefined()
    const shotPath = join(problemDirs(home).open, rec.screenshot_file)
    expect(readFileSync(shotPath).equals(PNG)).toBe(true)
    expect(statSync(shotPath).mode & 0o777).toBe(0o600)
    // complete now: a third copy changes nothing, not the file and not the picture
    const before = readFileSync(join(problemDirs(home).open, file), 'utf8')
    const other = Buffer.from('different bytes that must not replace the stored picture')
    const third = service(home, fakeClock(), {
      fetchScreenshot: async () => {
        writeFileSync(join(home, 'other.png'), other)
        return { path: join(home, 'other.png') }
      },
    })
    expect(await third.svc.onItem(p)).toBe('done')
    expect(readFileSync(join(problemDirs(home).open, file), 'utf8')).toBe(before)
    expect(readFileSync(shotPath).equals(PNG)).toBe(true)
  })

  describe('errors requeue-bug-report', () => {
    test("a thread's own session is refused it, even with the problem folder opened to it", () => {
      expect(refusedForWorkers(['errors', 'requeue-bug-report', newUlid()], true)).toBe(true)
      expect(refusedForWorkers(['errors', 'requeue-bug-report', newUlid()], false)).toBe(true)
    })
  })
})

describe('a report from another install (the bug inbox)', () => {
  function io() {
    const out: string[] = []
    const err: string[] = []
    return {
      out,
      err,
      io: {
        out: (l: string) => out.push(l),
        err: (l: string) => err.push(l),
        prompt: async () => '',
        sleep: async () => {},
        now: () => 0,
      },
    }
  }
  const env = (home: string) => loadEnv({ TALOS_APP_HOME: home })
  const theirs = (over: Partial<ProblemT> = {}): ProblemT =>
    problem({
      source: 'install',
      install: 'beta1',
      kind: 'owner',
      name: 'bug report',
      message: 'The send button did nothing',
      frames: [],
      versions: { app: '1.4.0', bridge: '1.4.0', relay: '1.4.0' },
      routes: [],
      attached: {
        what_went_wrong: 'The send button did nothing',
        expected: 'The message to go',
        errors: ['TypeError: x is not a function'],
        logs: 'line one\nline two',
        messages: [{ role: 'you', text: `a message she chose to send ${CANARY}` }],
        thread_id: 'general',
        screen: 'thread',
      },
      ...over,
    })

  test('a thread session sees the error lines only: her words, log and messages are withheld', async () => {
    const home = tempHome()
    const { svc } = service(home)
    await svc.onItem(theirs())
    const fp = (open(home)[0] as string).slice(0, 12)
    const s = io()
    expect(cmdErrors(env(home), ['show', fp], s.io, true)).toBe(0)
    const l = io()
    expect(cmdErrors(env(home), ['list'], l.io, true)).toBe(0)
    expect(l.out.join('\n')).toContain('install:beta1 from another install')
    expect(l.out.join('\n')).not.toContain('The send button did nothing')
    const text = s.out.join('\n')
    expect(text).not.toContain('The send button did nothing')
    expect(text).not.toContain(CANARY)
    expect(text).not.toContain('line one')
    expect(text).not.toContain('The message to go')
    expect(text).toContain('TypeError: x is not a function')
  })

  test('is scrubbed again on the Mac: a token in what it carried does not reach the file', async () => {
    const home = tempHome()
    const { svc } = service(home)
    const key = `sk-${'A1b2C3d4'.repeat(6)}`
    await svc.onItem(
      theirs({
        attached: { what_went_wrong: `pasted api_key=${key}`, errors: [`token=${key}`], logs: `Bearer ${key}` },
      }),
    )
    const raw = readFileSync(join(problemDirs(home).open, open(home)[0] as string), 'utf8')
    expect(raw).not.toContain(key)
  })
})
